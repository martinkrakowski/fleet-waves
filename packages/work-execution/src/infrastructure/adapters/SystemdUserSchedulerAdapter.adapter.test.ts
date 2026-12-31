import { spawn } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  promises as fsPromises,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import * as path from 'node:path';

import { afterAll, describe, expect, it, vi } from 'vitest';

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
import {
  SCHEDULER_LOCK_FILE,
  SystemdUserSchedulerAdapter,
} from './SystemdUserSchedulerAdapter.adapter.js';

const SERVICE_TEXT = '[Service]\nType=oneshot\n';
const TIMER_TEXT = '[Timer]\nOnBootSec=60s\n';
const SHADOW_SERVICE_TEXT = '[Service]\nType=oneshot\nExecStart=x\n';
const SHADOW_TIMER_TEXT = '[Timer]\nOnBootSec=120s\n';

const createdDirs: string[] = [];

afterAll(() => {
  for (const directory of createdDirs) {
    rmSync(directory, { recursive: true, force: true });
  }
});

function makeTempDir(): string {
  const directory = mkdtempSync(path.join(tmpdir(), 'fleet-daemon-adapter-'));
  createdDirs.push(directory);
  return directory;
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * The child that holds the unit directory's lock: it takes the lock file the
 * way the shared lock takes one (an exclusive create), names its holder the
 * way the shared lock names one, and keeps the lock until the release file
 * appears. Its three arguments are the lock, the ready file and the release
 * file.
 */
const LOCK_HOLDER_SCRIPT = `
import { closeSync, existsSync, openSync, readFileSync, unlinkSync, writeFileSync, writeSync } from 'node:fs';
import { hostname } from 'node:os';

const lockPath = process.argv[1];
const readyPath = process.argv[2];
const releasePath = process.argv[3];
const host = hostname().replace(/[^A-Za-z0-9.]/g, '_').slice(0, 64) || 'host';
let bootId = '';
try {
  bootId = readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim();
} catch {
  bootId = '';
}
const token = JSON.stringify({
  pid: process.pid,
  nonce: '0123456789abcdef',
  time: Date.now(),
  host,
  ...(bootId ? { bootId } : {}),
});
const handle = openSync(lockPath, 'wx', 0o600);
writeSync(handle, token);
closeSync(handle);
writeFileSync(readyPath, 'ready');
const timer = setInterval(() => {
  if (!existsSync(releasePath)) return;
  clearInterval(timer);
  try {
    unlinkSync(lockPath);
  } catch {
    // The lock is already gone.
  }
  process.exit(0);
}, 10);
`;

interface LockHolder {
  /** The file the child writes once it holds the lock. */
  readonly readyPath: string;
  /** Let the child give the lock back. */
  release(): void;
  /** Let the child give the lock back and end it. */
  stop(): void;
}

/** Start a child process that holds the unit directory's lock. */
function startLockHolder(dir: string): LockHolder {
  const readyPath = path.join(dir, 'holder.ready');
  const releasePath = path.join(dir, 'holder.release');
  const child = spawn(
    process.execPath,
    [
      '--input-type=module',
      '-e',
      LOCK_HOLDER_SCRIPT,
      path.join(dir, SCHEDULER_LOCK_FILE),
      readyPath,
      releasePath,
    ],
    { stdio: ['ignore', 'ignore', 'inherit'] },
  );
  const release = (): void => {
    writeFileSync(releasePath, 'release', 'utf8');
  };
  return {
    readyPath,
    release,
    stop: () => {
      release();
      child.kill();
    },
  };
}

/** Wait until the child process has taken the lock. */
async function waitForFile(target: string, timeoutMs = 3000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!existsSync(target)) {
    if (Date.now() > deadline) {
      throw new Error('the lock holder did not take the lock');
    }
    await delay(10);
  }
}

describe('SystemdUserSchedulerAdapter', () => {
  it('writes then reads back both unit files', async () => {
    const dir = makeTempDir();
    const adapter = new SystemdUserSchedulerAdapter({ unitDir: dir });
    await expect(
      adapter.write({ service: SERVICE_TEXT, timer: TIMER_TEXT }),
    ).resolves.toEqual({ service: 'written', timer: 'written' });
    expect(readFileSync(path.join(dir, DAEMON_SERVICE_UNIT_KEY), 'utf8')).toBe(
      SERVICE_TEXT,
    );
    expect(readFileSync(path.join(dir, DAEMON_TIMER_UNIT_KEY), 'utf8')).toBe(
      TIMER_TEXT,
    );
    await expect(
      adapter.read({ service: SERVICE_TEXT, timer: TIMER_TEXT }),
    ).resolves.toEqual({ service: 'unchanged', timer: 'unchanged' });
    await expect(
      adapter.read({ service: 'different', timer: TIMER_TEXT }),
    ).resolves.toEqual({ service: 'differs', timer: 'unchanged' });
  });

  it('reports unchanged on a second write of equal bytes', async () => {
    const dir = makeTempDir();
    const adapter = new SystemdUserSchedulerAdapter({ unitDir: dir });
    await adapter.write({ service: SERVICE_TEXT, timer: TIMER_TEXT });
    await expect(
      adapter.write({ service: SERVICE_TEXT, timer: TIMER_TEXT }),
    ).resolves.toEqual({ service: 'unchanged', timer: 'unchanged' });
  });

  it('remove deletes only the two unit files and leaves a sibling', async () => {
    const dir = makeTempDir();
    writeFileSync(path.join(dir, 'sibling.txt'), 'keep', 'utf8');
    const adapter = new SystemdUserSchedulerAdapter({ unitDir: dir });
    await adapter.write({ service: SERVICE_TEXT, timer: TIMER_TEXT });
    await expect(adapter.remove()).resolves.toEqual({
      service: 'absent',
      timer: 'absent',
      shadowIntake: { service: 'absent', timer: 'absent' },
      shadowRecordDay: { service: 'absent', timer: 'absent' },
    });
    expect(existsSync(path.join(dir, DAEMON_SERVICE_UNIT_KEY))).toBe(false);
    expect(existsSync(path.join(dir, DAEMON_TIMER_UNIT_KEY))).toBe(false);
    expect(readFileSync(path.join(dir, 'sibling.txt'), 'utf8')).toBe('keep');
  });

  it('remove of a missing file is absent', async () => {
    const dir = makeTempDir();
    const adapter = new SystemdUserSchedulerAdapter({ unitDir: dir });
    await expect(adapter.remove()).resolves.toEqual({
      service: 'absent',
      timer: 'absent',
      shadowIntake: { service: 'absent', timer: 'absent' },
      shadowRecordDay: { service: 'absent', timer: 'absent' },
    });
  });

  it('a symlink target is unreadable and the outside file is unchanged', async () => {
    const dir = makeTempDir();
    const outside = path.join(dir, 'outside');
    writeFileSync(outside, 'outside-content', 'utf8');
    symlinkSync(outside, path.join(dir, DAEMON_SERVICE_UNIT_KEY));
    const adapter = new SystemdUserSchedulerAdapter({ unitDir: dir });
    await expect(
      adapter.write({ service: SERVICE_TEXT, timer: TIMER_TEXT }),
    ).resolves.toEqual({ service: 'unreadable', timer: 'written' });
    await expect(
      adapter.read({ service: SERVICE_TEXT, timer: TIMER_TEXT }),
    ).resolves.toEqual({ service: 'unreadable', timer: 'unchanged' });
    await expect(adapter.remove()).resolves.toEqual({
      service: 'unreadable',
      timer: 'absent',
      shadowIntake: { service: 'absent', timer: 'absent' },
      shadowRecordDay: { service: 'absent', timer: 'absent' },
    });
    expect(readFileSync(outside, 'utf8')).toBe('outside-content');
  });

  it('a symlink already at the temp name is never written through', async () => {
    const dir = makeTempDir();
    const outside = path.join(dir, 'outside');
    writeFileSync(outside, 'outside-content', 'utf8');
    const adapter = new SystemdUserSchedulerAdapter({ unitDir: dir });
    // Pin the temp name the adapter builds so the symlink can be placed there.
    const dateNow = vi
      .spyOn(Date, 'now')
      .mockReturnValue(1_700_000_000_000);
    const random = vi.spyOn(Math, 'random').mockReturnValue(0.5);
    const expectedTemp = path.join(
      dir,
      `${DAEMON_SERVICE_UNIT_KEY}.tmp-1700000000000-i`,
    );
    try {
      symlinkSync(outside, expectedTemp);
      await expect(
        adapter.write({ service: SERVICE_TEXT, timer: TIMER_TEXT }),
      ).resolves.toEqual({ service: 'unreadable', timer: 'written' });
      expect(readFileSync(outside, 'utf8')).toBe('outside-content');
      expect(existsSync(path.join(dir, DAEMON_SERVICE_UNIT_KEY))).toBe(false);
    } finally {
      dateNow.mockRestore();
      random.mockRestore();
    }
  });

  it('read does not follow a symlink swapped in after the lstat check', async () => {
    const dir = makeTempDir();
    const outside = path.join(dir, 'outside');
    writeFileSync(outside, 'outside-content', 'utf8');
    const target = path.join(dir, DAEMON_SERVICE_UNIT_KEY);
    symlinkSync(outside, target);
    // Fake a passing lstat while the real name is a symlink: the read must
    // still refuse instead of following whatever the name points at.
    const realLstat = fsPromises.lstat.bind(fsPromises);
    const fakeStat = { isFile: () => true, isDirectory: () => false };
    const lstat = vi
      .spyOn(fsPromises, 'lstat')
      .mockImplementation(async (candidate: Parameters<typeof realLstat>[0]) =>
        candidate === target
          ? (fakeStat as never)
          : realLstat(candidate),
      );
    try {
      const adapter = new SystemdUserSchedulerAdapter({ unitDir: dir });
      await expect(
        adapter.read({ service: SERVICE_TEXT, timer: TIMER_TEXT }),
      ).resolves.toEqual({ service: 'unreadable', timer: 'absent' });
      expect(readFileSync(outside, 'utf8')).toBe('outside-content');
    } finally {
      lstat.mockRestore();
    }
  });

  it('a missing unitDir is unreadable and is not created', async () => {
    const dir = makeTempDir();
    const missing = path.join(dir, 'missing-units');
    const adapter = new SystemdUserSchedulerAdapter({ unitDir: missing });
    await expect(
      adapter.write({ service: SERVICE_TEXT, timer: TIMER_TEXT }),
    ).resolves.toEqual({ service: 'unreadable', timer: 'unreadable' });
    await expect(
      adapter.read({ service: SERVICE_TEXT, timer: TIMER_TEXT }),
    ).resolves.toEqual({ service: 'unreadable', timer: 'unreadable' });
    await expect(adapter.remove()).resolves.toEqual({
      service: 'unreadable',
      timer: 'unreadable',
      shadowIntake: { service: 'unreadable', timer: 'unreadable' },
      shadowRecordDay: { service: 'unreadable', timer: 'unreadable' },
    });
    expect(existsSync(missing)).toBe(false);
  });

  it('leaves lockRefusalReason undefined when the unit dir is unusable before locking', async () => {
    const dir = makeTempDir();
    const missing = path.join(dir, 'missing-units');
    const adapter = new SystemdUserSchedulerAdapter({ unitDir: missing });
    // The lock was never attempted, so there is no refusal reason to report.
    expect((await adapter.write({ service: SERVICE_TEXT, timer: TIMER_TEXT })).lockRefusalReason)
      .toBeUndefined();
    expect((await adapter.remove()).lockRefusalReason).toBeUndefined();
    expect(existsSync(missing)).toBe(false);
  });

  it('returns unreadable for all 6 units when unitDir is missing or a symlink (OD7a2)', async () => {
    const dir = makeTempDir();
    const missing = path.join(dir, 'missing-units');
    const adapter = new SystemdUserSchedulerAdapter({ unitDir: missing });
    const allPairs = {
      service: SERVICE_TEXT,
      timer: TIMER_TEXT,
      shadowIntake: { service: SHADOW_SERVICE_TEXT, timer: SHADOW_TIMER_TEXT },
      shadowRecordDay: { service: SHADOW_SERVICE_TEXT, timer: SHADOW_TIMER_TEXT },
    };
    await expect(adapter.write(allPairs)).resolves.toEqual({
      service: 'unreadable',
      timer: 'unreadable',
      shadowIntake: { service: 'unreadable', timer: 'unreadable' },
      shadowRecordDay: { service: 'unreadable', timer: 'unreadable' },
    });
    await expect(adapter.read(allPairs)).resolves.toEqual({
      service: 'unreadable',
      timer: 'unreadable',
      shadowIntake: { service: 'unreadable', timer: 'unreadable' },
      shadowRecordDay: { service: 'unreadable', timer: 'unreadable' },
    });
    // A symlinked unitDir is equally unusable.
    const symlinked = path.join(dir, 'symlinked-units');
    symlinkSync(missing, symlinked);
    const symlinkAdapter = new SystemdUserSchedulerAdapter({ unitDir: symlinked });
    await expect(symlinkAdapter.remove()).resolves.toEqual({
      service: 'unreadable',
      timer: 'unreadable',
      shadowIntake: { service: 'unreadable', timer: 'unreadable' },
      shadowRecordDay: { service: 'unreadable', timer: 'unreadable' },
    });
  });

  it('shadow intake units (OD7a1) write, read back and remove with the daemon units', async () => {
    const dir = makeTempDir();
    const adapter = new SystemdUserSchedulerAdapter({ unitDir: dir });
    const shadowIntake = {
      service: SHADOW_SERVICE_TEXT,
      timer: SHADOW_TIMER_TEXT,
    };
    await expect(
      adapter.write({ service: SERVICE_TEXT, timer: TIMER_TEXT, shadowIntake }),
    ).resolves.toEqual({
      service: 'written',
      timer: 'written',
      shadowIntake: { service: 'written', timer: 'written' },
    });
    expect(
      readFileSync(path.join(dir, SHADOW_INTAKE_SERVICE_UNIT_KEY), 'utf8'),
    ).toBe(SHADOW_SERVICE_TEXT);
    expect(
      readFileSync(path.join(dir, SHADOW_INTAKE_TIMER_UNIT_KEY), 'utf8'),
    ).toBe(SHADOW_TIMER_TEXT);
    await expect(
      adapter.read({ service: SERVICE_TEXT, timer: TIMER_TEXT, shadowIntake }),
    ).resolves.toEqual({
      service: 'unchanged',
      timer: 'unchanged',
      shadowIntake: { service: 'unchanged', timer: 'unchanged' },
    });
    await expect(adapter.remove()).resolves.toEqual({
      service: 'absent',
      timer: 'absent',
      shadowIntake: { service: 'absent', timer: 'absent' },
      shadowRecordDay: { service: 'absent', timer: 'absent' },
    });
    expect(existsSync(path.join(dir, SHADOW_INTAKE_SERVICE_UNIT_KEY))).toBe(false);
    expect(existsSync(path.join(dir, SHADOW_INTAKE_TIMER_UNIT_KEY))).toBe(false);
  });

  it('read and write without shadowIntake never touch the intake units', async () => {
    const dir = makeTempDir();
    const adapter = new SystemdUserSchedulerAdapter({ unitDir: dir });
    writeFileSync(
      path.join(dir, SHADOW_INTAKE_SERVICE_UNIT_KEY),
      SHADOW_SERVICE_TEXT,
      'utf8',
    );
    await expect(
      adapter.write({ service: SERVICE_TEXT, timer: TIMER_TEXT }),
    ).resolves.toEqual({ service: 'written', timer: 'written' });
    expect(readFileSync(path.join(dir, SHADOW_INTAKE_SERVICE_UNIT_KEY), 'utf8')).toBe(
      SHADOW_SERVICE_TEXT,
    );
    await expect(
      adapter.read({ service: SERVICE_TEXT, timer: TIMER_TEXT }),
    ).resolves.toEqual({ service: 'unchanged', timer: 'unchanged' });
  });

  // OD7a2 fix round: the shadowRecordDay pair is handled independently of
  // shadowIntake — a render may carry it without any intake units.
  it('read and write handle shadowRecordDay with no shadowIntake', async () => {
    const dir = makeTempDir();
    const adapter = new SystemdUserSchedulerAdapter({ unitDir: dir });
    const shadowRecordDay = {
      service: SHADOW_SERVICE_TEXT,
      timer: SHADOW_TIMER_TEXT,
    };
    await expect(
      adapter.write({ service: SERVICE_TEXT, timer: TIMER_TEXT, shadowRecordDay }),
    ).resolves.toEqual({
      service: 'written',
      timer: 'written',
      shadowRecordDay: { service: 'written', timer: 'written' },
    });
    expect(existsSync(path.join(dir, SHADOW_INTAKE_SERVICE_UNIT_KEY))).toBe(false);
    expect(existsSync(path.join(dir, SHADOW_INTAKE_TIMER_UNIT_KEY))).toBe(false);
    await expect(
      adapter.read({ service: SERVICE_TEXT, timer: TIMER_TEXT, shadowRecordDay }),
    ).resolves.toEqual({
      service: 'unchanged',
      timer: 'unchanged',
      shadowRecordDay: { service: 'unchanged', timer: 'unchanged' },
    });
  });

  it('a symlink at a shadow intake unit is unreadable and never followed (OD7a1)', async () => {
    const dir = makeTempDir();
    const outside = path.join(dir, 'outside');
    writeFileSync(outside, 'outside-content', 'utf8');
    symlinkSync(outside, path.join(dir, SHADOW_INTAKE_SERVICE_UNIT_KEY));
    const adapter = new SystemdUserSchedulerAdapter({ unitDir: dir });
    const shadowIntake = {
      service: SHADOW_SERVICE_TEXT,
      timer: SHADOW_TIMER_TEXT,
    };
    await expect(
      adapter.write({ service: SERVICE_TEXT, timer: TIMER_TEXT, shadowIntake }),
    ).resolves.toEqual({
      service: 'written',
      timer: 'written',
      shadowIntake: { service: 'unreadable', timer: 'written' },
    });
    await expect(
      adapter.read({ service: SERVICE_TEXT, timer: TIMER_TEXT, shadowIntake }),
    ).resolves.toEqual({
      service: 'unchanged',
      timer: 'unchanged',
      shadowIntake: { service: 'unreadable', timer: 'unchanged' },
    });
    await expect(adapter.remove()).resolves.toEqual({
      service: 'absent',
      timer: 'absent',
      shadowIntake: { service: 'unreadable', timer: 'absent' },
      shadowRecordDay: { service: 'absent', timer: 'absent' },
    });
    expect(readFileSync(outside, 'utf8')).toBe('outside-content');
  });

  it('remove clears the intake units even though remove takes no shadowIntake input (OD7a1)', async () => {
    const dir = makeTempDir();
    writeFileSync(
      path.join(dir, SHADOW_INTAKE_SERVICE_UNIT_KEY),
      SHADOW_SERVICE_TEXT,
      'utf8',
    );
    writeFileSync(
      path.join(dir, SHADOW_INTAKE_TIMER_UNIT_KEY),
      SHADOW_TIMER_TEXT,
      'utf8',
    );
    const adapter = new SystemdUserSchedulerAdapter({ unitDir: dir });
    // No daemon units exist at all: still exactly one remove call.
    await expect(adapter.remove()).resolves.toEqual({
      service: 'absent',
      timer: 'absent',
      shadowIntake: { service: 'absent', timer: 'absent' },
      shadowRecordDay: { service: 'absent', timer: 'absent' },
    });
    expect(existsSync(path.join(dir, SHADOW_INTAKE_SERVICE_UNIT_KEY))).toBe(false);
    expect(existsSync(path.join(dir, SHADOW_INTAKE_TIMER_UNIT_KEY))).toBe(false);
  });

  it('remove clears the record-day units too, even when shadow is off (OD7a2)', async () => {
    const dir = makeTempDir();
    const adapter = new SystemdUserSchedulerAdapter({ unitDir: dir });
    writeFileSync(
      path.join(dir, SHADOW_RECORD_DAY_SERVICE_UNIT_KEY),
      SHADOW_SERVICE_TEXT,
      'utf8',
    );
    writeFileSync(
      path.join(dir, SHADOW_RECORD_DAY_TIMER_UNIT_KEY),
      SHADOW_TIMER_TEXT,
      'utf8',
    );
    await expect(adapter.remove()).resolves.toEqual({
      service: 'absent',
      timer: 'absent',
      shadowIntake: { service: 'absent', timer: 'absent' },
      shadowRecordDay: { service: 'absent', timer: 'absent' },
    });
    expect(existsSync(path.join(dir, SHADOW_RECORD_DAY_SERVICE_UNIT_KEY))).toBe(false);
    expect(existsSync(path.join(dir, SHADOW_RECORD_DAY_TIMER_UNIT_KEY))).toBe(false);
  });

  it('writes, reads, and removes driver units without touching daemon or shadow unit files', async () => {
    const dir = makeTempDir();
    // A hand-written unit from before this change shares the folder.
    const handWrittenPath = path.join(dir, 'fleet-v2-driver.service');
    writeFileSync(handWrittenPath, 'hand-written\n', 'utf8');
    const adapter = new SystemdUserSchedulerAdapter({ unitDir: dir });
    // Write the daemon units through the default path first.
    await expect(
      adapter.write({ service: SERVICE_TEXT, timer: TIMER_TEXT }),
    ).resolves.toEqual({ service: 'written', timer: 'written' });
    // Write the driver pair with unit: 'driver'.
    await expect(
      adapter.write({
        service: SERVICE_TEXT,
        timer: TIMER_TEXT,
        unit: 'driver',
      }),
    ).resolves.toEqual({ service: 'written', timer: 'written' });
    expect(
      readFileSync(path.join(dir, DRIVER_SERVICE_UNIT_KEY), 'utf8'),
    ).toBe(SERVICE_TEXT);
    expect(readFileSync(handWrittenPath, 'utf8')).toBe('hand-written\n');
    await expect(
      adapter.read({ service: SERVICE_TEXT, timer: TIMER_TEXT, unit: 'driver' }),
    ).resolves.toEqual({ service: 'unchanged', timer: 'unchanged' });
    expect(readFileSync(handWrittenPath, 'utf8')).toBe('hand-written\n');
    // Removing the driver pair leaves the daemon units alone.
    await expect(adapter.remove('driver')).resolves.toEqual({
      service: 'absent',
      timer: 'absent',
    });
    expect(existsSync(path.join(dir, DRIVER_SERVICE_UNIT_KEY))).toBe(false);
    expect(existsSync(path.join(dir, DRIVER_TIMER_UNIT_KEY))).toBe(false);
    expect(existsSync(path.join(dir, DAEMON_SERVICE_UNIT_KEY))).toBe(true);
    expect(existsSync(path.join(dir, DAEMON_TIMER_UNIT_KEY))).toBe(true);
    expect(readFileSync(handWrittenPath, 'utf8')).toBe('hand-written\n');
    // A remove without an argument never touches the driver pair or the
    // hand-written unit, even when the pair exists again.
    writeFileSync(path.join(dir, DRIVER_SERVICE_UNIT_KEY), SERVICE_TEXT, 'utf8');
    writeFileSync(path.join(dir, DRIVER_TIMER_UNIT_KEY), TIMER_TEXT, 'utf8');
    await expect(adapter.remove()).resolves.toEqual({
      service: 'absent',
      timer: 'absent',
      shadowIntake: { service: 'absent', timer: 'absent' },
      shadowRecordDay: { service: 'absent', timer: 'absent' },
    });
    expect(existsSync(path.join(dir, DRIVER_SERVICE_UNIT_KEY))).toBe(true);
    expect(existsSync(path.join(dir, DRIVER_TIMER_UNIT_KEY))).toBe(true);
    expect(readFileSync(handWrittenPath, 'utf8')).toBe('hand-written\n');
  });

  it('serializes concurrent driver write and remove so no half pair is left', async () => {
    const dir = makeTempDir();
    const adapter = new SystemdUserSchedulerAdapter({ unitDir: dir });
    const serviceTarget = path.join(dir, DRIVER_SERVICE_UNIT_KEY);
    const realRename = fsPromises.rename.bind(fsPromises);
    let releaseRename!: () => void;
    const renameGate = new Promise<void>((resolve) => {
      releaseRename = resolve;
    });
    let paused = false;
    const rename = vi
      .spyOn(fsPromises, 'rename')
      .mockImplementation(async (from, to) => {
        if (!paused && String(to) === serviceTarget) {
          paused = true;
          await renameGate;
        }
        return realRename(from, to);
      });
    try {
      const writing = adapter.write({
        service: SERVICE_TEXT,
        timer: TIMER_TEXT,
        unit: 'driver',
      });
      while (!paused) {
        await new Promise((resolve) => setTimeout(resolve, 0));
      }
      const removing = adapter.remove('driver');
      // Without serialization the remove would run in the pause between the
      // service rename and the timer rename.
      await new Promise((resolve) => setTimeout(resolve, 20));
      releaseRename();
      await expect(writing).resolves.toEqual({
        service: 'written',
        timer: 'written',
      });
      await expect(removing).resolves.toEqual({
        service: 'absent',
        timer: 'absent',
      });
    } finally {
      rename.mockRestore();
    }
    expect(existsSync(serviceTarget)).toBe(false);
    expect(existsSync(path.join(dir, DRIVER_TIMER_UNIT_KEY))).toBe(false);
  });

  it('waits for the lock another process holds before it writes the driver pair', async () => {
    const dir = makeTempDir();
    const holder = startLockHolder(dir);
    try {
      await waitForFile(holder.readyPath);
      const adapter = new SystemdUserSchedulerAdapter({ unitDir: dir });
      let settled = false;
      const writing = adapter.write({
        service: SERVICE_TEXT,
        timer: TIMER_TEXT,
        unit: 'driver',
      });
      void writing.then(
        () => {
          settled = true;
        },
        () => {
          settled = true;
        },
      );
      // The other process still holds the lock: the pair is not written and
      // the write has not answered.
      await delay(200);
      expect(settled).toBe(false);
      expect(existsSync(path.join(dir, DRIVER_SERVICE_UNIT_KEY))).toBe(false);
      expect(existsSync(path.join(dir, DRIVER_TIMER_UNIT_KEY))).toBe(false);
      // The lock is given back: the write goes on and answers its pair.
      holder.release();
      await expect(writing).resolves.toEqual({
        service: 'written',
        timer: 'written',
      });
      expect(existsSync(path.join(dir, DRIVER_SERVICE_UNIT_KEY))).toBe(true);
      expect(existsSync(path.join(dir, DRIVER_TIMER_UNIT_KEY))).toBe(true);
      // The lock is released with the operation: the operator's unit
      // directory keeps no stray file.
      expect(existsSync(path.join(dir, SCHEDULER_LOCK_FILE))).toBe(false);
    } finally {
      holder.stop();
    }
  });

  it('answers unreadable for the pair when another process keeps the lock', async () => {
    const dir = makeTempDir();
    const holder = startLockHolder(dir);
    try {
      await waitForFile(holder.readyPath);
      const adapter = new SystemdUserSchedulerAdapter({
        unitDir: dir,
        lockTimeoutMs: 250,
      });
      await expect(
        adapter.write({
          service: SERVICE_TEXT,
          timer: TIMER_TEXT,
          unit: 'driver',
        }),
      ).resolves.toEqual({
        service: 'unreadable',
        timer: 'unreadable',
        lockRefusalReason: 'lock-timeout',
      });
      await expect(adapter.remove('driver')).resolves.toEqual({
        service: 'unreadable',
        timer: 'unreadable',
        lockRefusalReason: 'lock-timeout',
      });
      // Nothing was written: the pair is never half a pair.
      expect(existsSync(path.join(dir, DRIVER_SERVICE_UNIT_KEY))).toBe(false);
      expect(existsSync(path.join(dir, DRIVER_TIMER_UNIT_KEY))).toBe(false);
    } finally {
      holder.stop();
    }
  });

  it('answers lock-refused when the lock path cannot be created at all', async () => {
    const dir = makeTempDir();
    const lockPath = path.join(dir, SCHEDULER_LOCK_FILE);
    // The lock file cannot be created at all: the open is refused outright —
    // not waited for — and the unit files stay untouched. A permission error is
    // injected rather than set with chmod so the test also holds for root.
    const realOpen = fsPromises.open.bind(fsPromises);
    const open = vi.spyOn(fsPromises, 'open').mockImplementation(((
      target: Parameters<typeof fsPromises.open>[0],
      ...rest: unknown[]
    ) => {
      if (String(target) === lockPath) {
        const error = new Error('permission denied') as NodeJS.ErrnoException;
        error.code = 'EACCES';
        return Promise.reject(error);
      }
      return (realOpen as (...args: unknown[]) => Promise<unknown>)(target, ...rest);
    }) as never);
    const adapter = new SystemdUserSchedulerAdapter({ unitDir: dir, lockTimeoutMs: 60_000 });
    try {
      await expect(
        adapter.write({
          service: SERVICE_TEXT,
          timer: TIMER_TEXT,
          unit: 'driver',
        }),
      ).resolves.toEqual({
        service: 'unreadable',
        timer: 'unreadable',
        lockRefusalReason: 'lock-refused',
      });
      await expect(adapter.remove('driver')).resolves.toEqual({
        service: 'unreadable',
        timer: 'unreadable',
        lockRefusalReason: 'lock-refused',
      });
      expect(existsSync(path.join(dir, DRIVER_SERVICE_UNIT_KEY))).toBe(false);
      expect(existsSync(path.join(dir, DRIVER_TIMER_UNIT_KEY))).toBe(false);
    } finally {
      open.mockRestore();
    }
  });

  it('never recreates a unit directory removed while an operation waits', async () => {
    const dir = path.join(makeTempDir(), 'units');
    mkdirSync(dir);
    const holder = startLockHolder(dir);
    try {
      await waitForFile(holder.readyPath);
      const adapter = new SystemdUserSchedulerAdapter({ unitDir: dir });
      const pair = { service: SERVICE_TEXT, timer: TIMER_TEXT, unit: 'driver' } as const;
      // The first waits for the holder's lock; the second has passed its own check and waits behind it.
      const first = adapter.write(pair);
      const second = adapter.write(pair);
      await delay(100);
      rmSync(dir, { recursive: true, force: true });
      const unreadable = {
        service: 'unreadable',
        timer: 'unreadable',
        lockRefusalReason: 'lock-refused',
      };
      await expect(first).resolves.toEqual(unreadable);
      await expect(second).resolves.toEqual(unreadable);
      expect(existsSync(dir)).toBe(false);
    } finally {
      mkdirSync(dir, { recursive: true });
      holder.stop();
    }
  });

  it('reads without a lock file and without waiting for another process', async () => {
    const dir = makeTempDir();
    const adapter = new SystemdUserSchedulerAdapter({ unitDir: dir, lockTimeoutMs: 60_000 });
    const pair = { service: SERVICE_TEXT, timer: TIMER_TEXT, unit: 'driver' } as const;
    await adapter.write(pair);
    const holder = startLockHolder(dir);
    try {
      await waitForFile(holder.readyPath);
      const held = readFileSync(path.join(dir, SCHEDULER_LOCK_FILE), 'utf8');
      await expect(adapter.read(pair)).resolves.toEqual({ service: 'unchanged', timer: 'unchanged' });
      expect(readFileSync(path.join(dir, SCHEDULER_LOCK_FILE), 'utf8')).toBe(held);
    } finally {
      holder.stop();
    }
  });

  it('waits for the lock another process holds before it removes the driver pair', async () => {
    const dir = makeTempDir();
    const adapter = new SystemdUserSchedulerAdapter({ unitDir: dir });
    await adapter.write({
      service: SERVICE_TEXT,
      timer: TIMER_TEXT,
      unit: 'driver',
    });
    const holder = startLockHolder(dir);
    try {
      await waitForFile(holder.readyPath);
      let settled = false;
      const removing = adapter.remove('driver');
      void removing.then(
        () => {
          settled = true;
        },
        () => {
          settled = true;
        },
      );
      await delay(200);
      expect(settled).toBe(false);
      // The pair is still whole while the other process holds the lock.
      expect(existsSync(path.join(dir, DRIVER_SERVICE_UNIT_KEY))).toBe(true);
      expect(existsSync(path.join(dir, DRIVER_TIMER_UNIT_KEY))).toBe(true);
      holder.release();
      await expect(removing).resolves.toEqual({
        service: 'absent',
        timer: 'absent',
      });
      expect(existsSync(path.join(dir, DRIVER_SERVICE_UNIT_KEY))).toBe(false);
      expect(existsSync(path.join(dir, DRIVER_TIMER_UNIT_KEY))).toBe(false);
    } finally {
      holder.stop();
    }
  });
});
