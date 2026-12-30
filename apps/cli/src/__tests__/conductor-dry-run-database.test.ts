/**
 * `conductor run --dry-run` and a state directory whose attempt store moved into the
 * database: the scratch copy carries the database beside the marker, the rows that are
 * still in the source's side file travel with it, the real database keeps its rows, and a
 * copy that cannot be made ends the dry run with the fixed message and no scratch folder
 * left.
 */

import { createHash } from 'node:crypto';
import { chmodSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { AttemptRecord, StateDatabase } from '@fleet/work-execution';
import {
  copyStateDatabase,
  ensureWorkExecutionSchema,
  formatStoreMarker,
  openStateConnection,
  openStateDatabase,
  startAttemptShadow,
  switchAttemptStoreToDatabase,
  writeAttemptRow,
  STATE_BACKUP_TIME_LIMIT_MS,
} from '@fleet/work-execution';

import { createFleetCliRuntime, type FleetCliRuntime } from '../composition.js';
import { runCli } from '../index.js';
import type { CliIo } from '../index.js';
import type { ConductorCliOptions } from '../conductor.js';
import { DRY_RUN_BRIEF_PROSE, DRY_RUN_MANIFEST_JSON } from '../conductor-dry-run.js';

const NOW = '2026-10-27T10:00:00.000Z';
const RUN_ID = 'run-01JB0000000000000000000000';
const ATTEMPT_ID = 'attempt-example-1';
const WORKTREE = '/tmp/fleet-example/wt/run-01JB0000000000000000000000';
const DATABASE = 'work-execution.db';
const COPY_REFUSED = 'conductor run --dry-run could not copy the state stores';

const SEAT_PLAN = {
  version: 1 as const,
  'first-pass': [
    { id: 'fp-1', model: 'model-example-1', tool: 'opencode' },
    { id: 'fp-2', model: 'model-example-2', tool: 'opencode' },
  ],
  fix: [{ id: 'fx-1', model: 'model-example-1', tool: 'opencode' }],
  review: [{ id: 'review-dry-run', model: 'example/dry-run-reviewer' }],
};

const SEAT_SELECTION = {
  role: 'first-pass' as const,
  seatIndex: 0,
  seatId: 'fp-1',
  model: 'model-example-1',
  tool: 'opencode',
  variant: null,
  agent: null,
};

/** The digest of the dry-run fake's frozen brief, as a collected attempt carries it. */
const BRIEF_DIGEST = createHash('sha256')
  .update(DRY_RUN_BRIEF_PROSE + '\n' + DRY_RUN_MANIFEST_JSON, 'utf8')
  .digest('hex');

const ATTEMPT: AttemptRecord = {
  id: ATTEMPT_ID,
  workOrderId: 'wo-example-1',
  kind: 'initial',
  fixNumber: 0,
  priorAttemptId: null,
  worktreePath: WORKTREE,
  baseCommit: 'a'.repeat(40),
  state: 'intent-recorded',
  outcome: null,
  revision: 0,
  briefDigest: BRIEF_DIGEST,
  briefPackagePath: '.lane/brief.md',
  sessionId: null,
  completionReceipt: null,
  artifacts: null,
  seatPlan: SEAT_PLAN,
  seatSelection: SEAT_SELECTION,
  runner: {
    kind: 'opencode',
    remotePort: null,
    host: 'lane-example',
    hostName: 'lane-example',
    agent: null,
    model: null,
    variant: null,
  },
  stopReason: 'none',
  createdAtIso: NOW,
  updatedAtIso: NOW,
};

/**
 * A second attempt, of another work order and of no run: the dry run never writes it, so
 * the row it leaves behind is the one the copy carried.
 */
const SIDE_ATTEMPT: AttemptRecord = {
  ...ATTEMPT,
  id: 'attempt-example-2',
  workOrderId: 'wo-example-2',
  revision: 1,
};

/** A spy runner: the dry-run must never dispatch a subprocess. */
function throwingRunSubprocess(): never {
  throw new Error('the conductor must never dispatch a subprocess');
}

function captureIo(): CliIo & { readonly outLines: string[]; readonly errLines: string[] } {
  const outLines: string[] = [];
  const errLines: string[] = [];
  return {
    outLines,
    errLines,
    stdout: (text: string) => {
      outLines.push(text);
    },
    stderr: (text: string) => {
      errLines.push(text);
    },
  };
}

interface DryRunResult {
  readonly code: number;
  readonly stdout: string;
  readonly stderr: string;
}

async function runDryRun(
  runtime: FleetCliRuntime,
  cliOptions: Omit<ConductorCliOptions, 'now'>,
  onStdout?: () => void,
): Promise<DryRunResult> {
  const captured = captureIo();
  const io: CliIo = {
    stdout: (text: string) => {
      onStdout?.();
      captured.stdout(text);
    },
    stderr: captured.stderr,
  };
  const code = await runCli(
    ['conductor', 'run', '--dry-run', '--once'],
    io,
    runtime,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    { now: () => NOW, ...cliOptions },
  );
  return { code, stdout: captured.outLines.join(''), stderr: captured.errLines.join('') };
}

/** Scratch directories of the dry-run currently present under the (private) temp directory. */
function dryRunScratchDirs(): string[] {
  return readdirSync(tmpdir()).filter((name) => name.startsWith('fleet-v2-conductor-dry-run-'));
}

/** The one scratch directory of the dry-run, or `null` when there is none. */
function onlyScratchDir(): string | null {
  const dirs = dryRunScratchDirs();
  return dirs.length === 1 ? join(tmpdir(), dirs[0]!) : null;
}

/** Every complete row of the attempt table of one database, in row order. */
function attemptRows(databasePath: string): Array<Record<string, unknown>> {
  const handle = openStateDatabase({ filePath: databasePath, create: false });
  try {
    return handle.read((statements) =>
      statements.all('SELECT * FROM attempt ORDER BY rowid').map((row) => {
        const record = row as Record<string, unknown>;
        return Object.fromEntries(Object.keys(record).sort().map((key) => [key, record[key]]));
      }),
    );
  } finally {
    handle.close();
  }
}

/**
 * A second connection to the real database, kept open for the whole run: closing the last
 * one folds the side file into the database, and a plain file copy would then hold every
 * row. The row this connection writes therefore lives in the side file only.
 */
function openLiveDatabase(dir: string): StateDatabase {
  return openStateDatabase({ filePath: join(dir, DATABASE), create: false });
}

/**
 * Writes one attempt into the real database's side file and keeps the connection open, so
 * the row is in the side file only until the caller closes it.
 */
function writeSideFileRow(dir: string): StateDatabase {
  const live = openLiveDatabase(dir);
  live.write((statements) => writeAttemptRow(statements, SIDE_ATTEMPT));
  return live;
}

/** A state directory whose attempt store moved into the database: `attempts.json` is a marker. */
async function seedSwitchedState(runtime: FleetCliRuntime, dir: string): Promise<void> {
  await runtime.execution.workOrderRepository.saveWorkOrder({
    id: 'wo-example-1',
    projectId: 'project-example-1',
    taskId: 'task-example-1',
    laneId: 'lane-example-1',
    repository: 'repo-example-1',
    baseCommit: 'a'.repeat(40),
    ownedPaths: ['packages/example/src'],
    policyRevision: 'policy-example-1',
    prerequisiteWorkOrderIds: [],
    state: 'approved',
    revision: 1,
    createdAtIso: NOW,
    updatedAtIso: NOW,
  });
  await runtime.execution.executionJournal.saveCapacityReservation({
    id: 'res-01JB0000000000000000000001',
    attemptId: ATTEMPT_ID,
    hostId: 'lane-example',
    slotIndex: 0,
    held: true,
    seatTool: 'opencode',
    hostName: 'lane-example',
    hostKind: 'opencode',
    transport: 'local',
    sshAlias: null,
    port: null,
    worktreePath: WORKTREE,
    reservedAtIso: NOW,
    releasedAtIso: null,
  });
  await runtime.execution.attemptRepository.saveAttempt(ATTEMPT);
  const shadow = await startAttemptShadow(dir);
  expect(shadow.ok).toBe(true);
  const switched = await switchAttemptStoreToDatabase(dir);
  expect(switched.ok).toBe(true);
}

/** The generation the database's own row holds for the attempts store. */
function storedGeneration(directory: string): string {
  const handle = openStateDatabase({ filePath: join(directory, DATABASE), create: false });
  try {
    return handle.read((statements) => {
      const row = statements.get(
        "SELECT generation FROM store_state WHERE store = 'attempts'",
      ) as { readonly generation?: unknown } | undefined;
      if (typeof row?.generation !== 'string') throw new Error('the store row holds no generation');
      return row.generation;
    });
  } finally {
    handle.close();
  }
}

/** The run the dry run advances: it holds the attempt the database carries. */
async function seedRun(runtime: FleetCliRuntime): Promise<void> {
  const run = await runtime.conductor.laneRunRepository.create({
    version: 1,
    runId: RUN_ID,
    workOrderId: 'wo-example-1',
    tier: 2,
    seatPlanRef: 'a'.repeat(64),
    cursors: { 'first-pass': null, fix: null, review: null },
    round: 0,
    attemptIds: [ATTEMPT_ID],
    prNumber: null,
    parked: null,
    parkCount: 0,
    lease: null,
    revision: 1,
    runPolicyRevision: 'policy-example-1',
    branchName: 'fleet/' + RUN_ID,
  });
  expect(run.outcome).toBe('saved');
}

/** A state directory with a database of its own and an attempt store file of the given text. */
function seedDatabaseAndStore(directory: string, text: string): void {
  writeFileSync(join(directory, 'attempts.json'), text, 'utf8');
  const handle = openStateDatabase({ filePath: join(directory, DATABASE), create: true });
  ensureWorkExecutionSchema(handle);
  handle.close();
}

/** A source database with the work-execution schema and one row of the given body size. */
function seedSourceDatabase(directory: string, bodyBytes: number): string {
  const source = join(directory, 'source.db');
  const handle = openStateDatabase({ filePath: source, create: true });
  ensureWorkExecutionSchema(handle);
  handle.write((statements) => {
    statements.run(
      'INSERT INTO attempt (id, work_order_id, state, revision, created_at, updated_at, body) ' +
        "VALUES ('source-1', 'wo-1', 'intent-recorded', 0, NULL, NULL, ?)",
      'x'.repeat(bodyBytes),
    );
  });
  handle.close();
  return source;
}

/** The bytes SQLite writes at the head of every journal; a journal that starts with them is hot. */
const JOURNAL_MAGIC = Buffer.from([0xd9, 0xd5, 0x05, 0xf9, 0x20, 0xa1, 0x63, 0xd7]);
/** The size of the journal header that stands before the first page image. */
const JOURNAL_HEADER_SIZE = 512;
/** The sector size the journal header names. */
const JOURNAL_SECTOR_SIZE = 512;

/** SQLite's journal checksum: the nonce plus every two-hundredth byte from the end of the page. */
function journalChecksum(page: Buffer, nonce: number): number {
  let sum = nonce >>> 0;
  for (let index = page.length - 200; index > 0; index -= 200) {
    sum = (sum + (page[index] ?? 0)) >>> 0;
  }
  return sum >>> 0;
}

/**
 * The hot rollback journal a writer leaves behind when it dies in the middle of a transaction:
 * the magic that marks the journal as hot, and the page image that the interrupted transaction
 * would roll back to. A read-write open of the database replays it and rewrites the database.
 */
function hotRollbackJournal(database: Buffer, nonce: number): Buffer {
  const pageSize = database.readUInt16BE(16) === 1 ? 65536 : database.readUInt16BE(16);
  const page = Buffer.from(database.subarray(0, pageSize));
  // The change the replay would leave in the database: the page's own change counter.
  page.writeUInt32BE(page.readUInt32BE(24) + 1, 24);
  const header = Buffer.alloc(JOURNAL_HEADER_SIZE);
  JOURNAL_MAGIC.copy(header, 0); // the bytes that mark the journal as hot
  header.writeUInt32BE(1, 8); // the number of page records that follow
  header.writeUInt32BE(nonce, 12); // the nonce the page checksum is built from
  header.writeUInt32BE(database.readUInt32BE(28), 16); // the size of the database in pages
  header.writeUInt32BE(JOURNAL_SECTOR_SIZE, 20); // the sector size of the writer
  header.writeUInt32BE(pageSize, 24); // the page size of the records that follow
  const record = Buffer.alloc(4 + pageSize + 4);
  record.writeUInt32BE(1, 0); // the number of the page the record holds
  page.copy(record, 4);
  record.writeUInt32BE(journalChecksum(page, nonce), 4 + pageSize);
  return Buffer.concat([header, record]);
}

/** Switches one database to the rollback-journal mode, the mode a hot journal belongs to. */
function useRollbackJournal(databasePath: string): void {
  const connection = openStateConnection({ filePath: databasePath, create: false });
  connection.exec('PRAGMA journal_mode = DELETE');
  connection.close();
}

/**
 * A connection whose two check statements answer with the given values; every other path is
 * opened for real, so the copy itself still runs against a real database.
 */
function answeringCheck(integrity: unknown, count: unknown, target: string): typeof openStateConnection {
  return (options) => {
    if (options.filePath !== resolve(target)) return openStateConnection(options);
    return {
      prepare: (sql: string) => ({
        all: () => integrity,
        get: () => (sql.includes('count') ? count : undefined),
      }),
      close: () => undefined,
    } as unknown as DatabaseSync;
  };
}

/** The pass lines of stdout, in order. */
function passLines(stdout: string): Array<Record<string, unknown>> {
  return stdout
    .split('\n')
    .map((line) => {
      try {
        return JSON.parse(line) as Record<string, unknown>;
      } catch {
        return null;
      }
    })
    .filter((parsed): parsed is Record<string, unknown> => parsed !== null && typeof parsed.pass === 'number');
}

describe('conductor run --dry-run copies a moved attempt store', { timeout: 60_000 }, () => {
  const savedTmpdir = process.env.TMPDIR;
  let privateTmp = '';
  let dir = '';
  beforeEach(() => {
    privateTmp = mkdtempSync(join(tmpdir(), 'fleet-v2-dry-run-database-scope-'));
    process.env.TMPDIR = privateTmp;
    dir = mkdtempSync(join(privateTmp, 'state-'));
  });
  afterEach(() => {
    vi.restoreAllMocks();
    if (savedTmpdir === undefined) {
      delete process.env.TMPDIR;
    } else {
      process.env.TMPDIR = savedTmpdir;
    }
    rmSync(privateTmp, { recursive: true, force: true });
  });

  it('a dry run of a switched state directory reads the attempts from a scratch database', async () => {
    const runtime = createFleetCliRuntime({ stateDir: dir, runSubprocess: throwingRunSubprocess });
    await seedSwitchedState(runtime, dir);
    await seedRun(runtime);
    // One attempt lives in the source's side file only.
    const live = writeSideFileRow(dir);
    let scratchRows: Array<Record<string, unknown>> = [];
    let scratchEntries: string[] = [];

    const result = await runDryRun(runtime, { stateDir: dir, sleep: async () => undefined }, () => {
      const scratch = onlyScratchDir();
      scratchEntries = scratch === null ? [] : readdirSync(scratch);
      scratchRows = scratch === null ? [] : attemptRows(join(scratch, DATABASE));
    });

    expect(result.code).toBe(0);
    expect(result.stderr).toBe('');
    // The scratch directory carried the database beside the marker...
    expect(scratchEntries).toContain(DATABASE);
    // ...and the copy holds the row that was only in the source's side file.
    expect(scratchRows).toContainEqual(
      expect.objectContaining({ id: 'attempt-example-2', revision: 1, work_order_id: 'wo-example-2' }),
    );
    // The plain file of the source does not hold that row: only SQLite's backup does.
    expect(readFileSync(join(dir, DATABASE), 'utf8')).not.toContain('attempt-example-2');
    // The run advanced, which it can only do with the attempt the scratch database holds.
    const passes = passLines(result.stdout);
    expect(passes).toHaveLength(1);
    expect(passes[0]!['runs']).toHaveLength(1);
    live.close();
  });

  it('a dry run changes nothing in the real database', async () => {
    const runtime = createFleetCliRuntime({ stateDir: dir, runSubprocess: throwingRunSubprocess });
    await seedSwitchedState(runtime, dir);
    await seedRun(runtime);
    const live = writeSideFileRow(dir);
    const before = attemptRows(join(dir, DATABASE));
    let scratchRows: Array<Record<string, unknown>> = [];

    const result = await runDryRun(runtime, { stateDir: dir, sleep: async () => undefined }, () => {
      const scratch = onlyScratchDir();
      scratchRows = scratch === null ? [] : attemptRows(join(scratch, DATABASE));
    });

    expect(result.code).toBe(0);
    expect(result.stderr).toBe('');
    // The real database holds the same complete rows as before the dry run.
    expect(attemptRows(join(dir, DATABASE))).toEqual(before);
    expect(before.map((row) => [row.id, row.work_order_id, row.revision])).toEqual([
      [ATTEMPT_ID, 'wo-example-1', 0],
      ['attempt-example-2', 'wo-example-2', 1],
    ]);
    expect(before.every((row) => typeof row.body === 'string' && row.body.length > 0)).toBe(true);
    // The scratch copy is where the dry run wrote: its rows differ from the real ones.
    expect(scratchRows).not.toEqual(before);
    expect(scratchRows).toContainEqual(
      expect.objectContaining({ id: 'attempt-example-2', revision: 1, work_order_id: 'wo-example-2' }),
    );
    live.close();
  });

  it('a dry run refuses a marker beside a row that is not in database mode, and repairs nothing', async () => {
    const runtime = createFleetCliRuntime({ stateDir: dir, runSubprocess: throwingRunSubprocess });
    await runtime.execution.attemptRepository.saveAttempt(ATTEMPT);
    const shadow = await startAttemptShadow(dir);
    expect(shadow.ok).toBe(true);
    // A marker of the generation the database holds, beside a row that still says shadow:
    // an interrupted switch, which nothing here may repair.
    const generation = storedGeneration(dir);
    writeFileSync(join(dir, 'attempts.json'), formatStoreMarker('attempts', generation));
    await seedRun(runtime);
    const before = readFileSync(join(dir, DATABASE));
    const scratchBefore = dryRunScratchDirs();

    const result = await runDryRun(runtime, { stateDir: dir, sleep: async () => undefined });

    expect(result.code).toBe(1);
    expect(result.stderr).toContain('not-switched');
    expect(result.stderr).not.toContain(COPY_REFUSED);
    expect(dryRunScratchDirs()).toEqual(scratchBefore);
    // The real state directory is untouched: the refusal is the scratch store's own.
    expect(readFileSync(join(dir, DATABASE)).equals(before)).toBe(true);
    expect(readFileSync(join(dir, 'attempts.json'), 'utf8')).toBe(
      formatStoreMarker('attempts', generation).toString('utf8'),
    );
  });

  it('a dry run stops and removes the scratch folder when the database is missing', async () => {
    const runtime = createFleetCliRuntime({ stateDir: dir, runSubprocess: throwingRunSubprocess });
    await seedSwitchedState(runtime, dir);
    await seedRun(runtime);
    rmSync(join(dir, DATABASE), { force: true });
    rmSync(join(dir, `${DATABASE}-wal`), { force: true });
    rmSync(join(dir, `${DATABASE}-shm`), { force: true });
    const scratchBefore = dryRunScratchDirs();

    const result = await runDryRun(runtime, { stateDir: dir, sleep: async () => undefined });

    expect(result.code).toBe(1);
    expect(result.stdout).toBe('');
    expect(result.stderr.split('\n')[0]).toBe(COPY_REFUSED);
    expect(result.stderr).not.toContain(dir);
    expect(dryRunScratchDirs()).toEqual(scratchBefore);
  });

  it('a dry run stops with the copy message when the database cannot be copied', async () => {
    const runtime = createFleetCliRuntime({ stateDir: dir, runSubprocess: throwingRunSubprocess });
    await seedSwitchedState(runtime, dir);
    await seedRun(runtime);
    // Bytes that are not a database: the copy is refused before it writes anything.
    writeFileSync(join(dir, DATABASE), 'not a database '.repeat(600), { mode: 0o600 });
    const scratchBefore = dryRunScratchDirs();

    const result = await runDryRun(runtime, { stateDir: dir, sleep: async () => undefined });

    expect(result.code).toBe(1);
    expect(result.stdout).toBe('');
    expect(result.stderr.split('\n')[0]).toBe(COPY_REFUSED);
    expect(result.stderr).not.toContain(dir);
    expect(dryRunScratchDirs()).toEqual(scratchBefore);
    expect(readFileSync(join(dir, DATABASE), 'utf8')).toBe('not a database '.repeat(600));
  });

  it('a dry run stops with the copy message when the database is empty', async () => {
    const runtime = createFleetCliRuntime({ stateDir: dir, runSubprocess: throwingRunSubprocess });
    await seedSwitchedState(runtime, dir);
    await seedRun(runtime);
    writeFileSync(join(dir, DATABASE), '', { mode: 0o600 });
    const scratchBefore = dryRunScratchDirs();

    const result = await runDryRun(runtime, { stateDir: dir, sleep: async () => undefined });

    expect(result.code).toBe(1);
    expect(result.stdout).toBe('');
    expect(result.stderr.split('\n')[0]).toBe(COPY_REFUSED);
    expect(result.stderr).not.toContain(dir);
    expect(dryRunScratchDirs()).toEqual(scratchBefore);
    // The source stays as it was: the refusal is the copy's, and it opened nothing.
    expect(readFileSync(join(dir, DATABASE))).toHaveLength(0);
  });

  it('a dry run stops with the copy message when the source holds a hot rollback journal', async () => {
    const runtime = createFleetCliRuntime({ stateDir: dir, runSubprocess: throwingRunSubprocess });
    await seedSwitchedState(runtime, dir);
    await seedRun(runtime);
    const database = join(dir, DATABASE);
    useRollbackJournal(database);
    const before = readFileSync(database);
    const journalPath = `${database}-journal`;
    writeFileSync(journalPath, hotRollbackJournal(before, 0x0badc0de));
    const journal = readFileSync(journalPath);
    const scratchBefore = dryRunScratchDirs();

    const result = await runDryRun(runtime, { stateDir: dir, sleep: async () => undefined });

    expect(result.code).toBe(1);
    expect(result.stdout).toBe('');
    expect(result.stderr.split('\n')[0]).toBe(COPY_REFUSED);
    expect(result.stderr).not.toContain(dir);
    expect(dryRunScratchDirs()).toEqual(scratchBefore);
    // The real store keeps its rows and its journal: the dry run rolled nothing back.
    expect(readFileSync(database).equals(before)).toBe(true);
    expect(readFileSync(journalPath).equals(journal)).toBe(true);
  });

  it('a dry run without a marker opens no database', async () => {
    const runtime = createFleetCliRuntime({ stateDir: dir, runSubprocess: throwingRunSubprocess });
    await runtime.execution.attemptRepository.saveAttempt(ATTEMPT);
    // A shadow database beside the file that is still the truth.
    const shadow = await startAttemptShadow(dir);
    expect(shadow.ok).toBe(true);
    // The state connection may not open it: a copy of it would be refused.
    chmodSync(join(dir, DATABASE), 0o644);
    const before = readFileSync(join(dir, DATABASE));
    let scratchEntries: string[] = [];

    const result = await runDryRun(runtime, { stateDir: dir, sleep: async () => undefined }, () => {
      const scratch = onlyScratchDir();
      scratchEntries = scratch === null ? [] : readdirSync(scratch);
    });

    expect(result.code).toBe(0);
    expect(result.stderr).toBe('');
    // The scratch directory was seen, and it held no database: none was copied.
    expect(scratchEntries.length).toBeGreaterThan(0);
    expect(scratchEntries).not.toContain(DATABASE);
    // The database was neither opened nor written.
    expect(readFileSync(join(dir, DATABASE)).equals(before)).toBe(true);
    expect(statSync(join(dir, DATABASE)).mode & 0o7777).toBe(0o644);
  });

  it.each([
    ['an unknown key', '[{"schemaVersion":"database","database":"work-execution.db","store":"attempts","generation":"' + 'a'.repeat(32) + '","extra":1}]'],
    ['a reserved key', '[{"schemaVersion":"database","database":"work-execution.db","store":"attempts","generation":"' + 'a'.repeat(32) + '","__proto__":{}}]'],
    ['the constructor reserved key', '[{"schemaVersion":"database","database":"work-execution.db","store":"attempts","generation":"' + 'a'.repeat(32) + '","constructor":{}}]'],
    ['the prototype reserved key', '[{"schemaVersion":"database","database":"work-execution.db","store":"attempts","generation":"' + 'a'.repeat(32) + '","prototype":{}}]'],
    ['an array-like object', '{"0":{},"length":1}'],
    ['more bytes than the marker reader reads', '[{"schemaVersion":"database","database":"work-execution.db","store":"attempts","generation":"' + 'a'.repeat(32) + '","padding":"' + 'x'.repeat(600) + '"}]'],
  ])('a dry run copies no database when the attempt store file holds %s', async (_label, text) => {
    seedDatabaseAndStore(dir, text);
    const runtime = createFleetCliRuntime({ stateDir: dir, runSubprocess: throwingRunSubprocess });
    let scratchEntries: string[] = [];

    const result = await runDryRun(runtime, { stateDir: dir, sleep: async () => undefined }, () => {
      const scratch = onlyScratchDir();
      scratchEntries = scratch === null ? [] : readdirSync(scratch);
    });

    expect(result.code).toBe(0);
    expect(result.stderr).toBe('');
    // The scratch directory was seen, and it held no database: the file is no marker.
    expect(scratchEntries.length).toBeGreaterThan(0);
    expect(scratchEntries).not.toContain(DATABASE);
  });

  it.each([
    ['a missing field', [{}], { records: 1 }],
    ['a null row', [null], { records: 1 }],
    ['a wrong type', [{ integrity_check: 1 }], { records: 1 }],
    ['no count row', [{ integrity_check: 'ok' }], undefined],
  ])('a database copy refuses a check answer with %s', async (_label, integrity, count) => {
    const source = seedSourceDatabase(dir, 16);
    const target = join(dir, 'copy.db');

    const result = await copyStateDatabase(source, target, { open: answeringCheck(integrity, count, target) });

    expect(result).toEqual({ outcome: 'refused', reason: 'check-failed' });
    expect(existsSync(target)).toBe(false);
  });

  it('a database copy leaves a rollback-journal source in its own journal mode and bytes', async () => {
    const source = seedSourceDatabase(dir, 16);
    const connection = openStateConnection({ filePath: source, create: false });
    connection.exec('PRAGMA journal_mode = DELETE');
    connection.close();
    const before = readFileSync(source);
    const target = join(dir, 'copy.db');

    const result = await copyStateDatabase(source, target);

    expect(result).toEqual({ outcome: 'copied', records: 1 });
    expect(readFileSync(source)).toEqual(before);
    // SQLite's file header keeps the rollback-journal marker, and no side file appeared.
    expect(readFileSync(source)[18]).toBe(1);
    expect(readFileSync(source)[19]).toBe(1);
    expect(existsSync(`${source}-wal`)).toBe(false);
    expect(existsSync(`${source}-shm`)).toBe(false);
  });

  it('a database copy refuses a hot rollback journal and leaves the source and its journal alone', async () => {
    const source = seedSourceDatabase(dir, 16);
    useRollbackJournal(source);
    const before = readFileSync(source);
    const journalPath = `${source}-journal`;
    writeFileSync(journalPath, hotRollbackJournal(before, 0x1234abcd));
    const journal = readFileSync(journalPath);
    const target = join(dir, 'copy.db');

    const result = await copyStateDatabase(source, target);

    expect(result).toEqual({ outcome: 'refused', reason: 'source-hot-journal' });
    expect(existsSync(target)).toBe(false);
    // Neither the database nor its journal changed: no recovery ran on the source.
    expect(readFileSync(source).equals(before)).toBe(true);
    expect(readFileSync(journalPath).equals(journal)).toBe(true);
  });

  it('a database copy refuses a missing source and an empty source', async () => {
    const source = seedSourceDatabase(dir, 16);
    const target = join(dir, 'copy.db');

    await expect(copyStateDatabase(join(dir, 'absent.db'), target)).resolves.toEqual({
      outcome: 'refused',
      reason: 'file-missing',
    });
    expect(existsSync(target)).toBe(false);

    const empty = join(dir, 'empty.db');
    writeFileSync(empty, '', { mode: 0o600 });
    await expect(copyStateDatabase(empty, target)).resolves.toEqual({
      outcome: 'refused',
      reason: 'source-empty',
    });
    expect(existsSync(target)).toBe(false);
    // An empty source is never opened, so its bytes stay as they are.
    expect(readFileSync(empty, 'utf8')).toBe('');
    expect(existsSync(source)).toBe(true);
  });

  it.each(['-wal', '-shm', '-journal'])(
    'a database copy refuses a target with a %s side file and leaves that file alone',
    async (suffix) => {
      const source = seedSourceDatabase(dir, 16);
      const target = join(dir, 'target.db');
      const sideFile = `${target}${suffix}`;
      writeFileSync(sideFile, 'kept from an earlier database');

      // The time limit is already passed, so a copy that started would fail and clean up.
      let calls = 0;
      const result = await copyStateDatabase(source, target, {
        timeLimitMs: 0,
        nowMs: () => (calls += 1),
      });

      expect(result).toEqual({ outcome: 'refused', reason: 'target-exists' });
      expect(readFileSync(sideFile, 'utf8')).toBe('kept from an earlier database');
      expect(existsSync(target)).toBe(false);

      rmSync(sideFile);
      await expect(copyStateDatabase(source, target)).resolves.toMatchObject({ outcome: 'copied' });
    },
  );

  it('a database copy refuses when the time limit passes', async () => {
    // More than one step of the backup, so the limit is judged while the copy runs.
    const source = seedSourceDatabase(dir, 5 * 1024 * 1024);
    const target = join(dir, 'copy.db');
    let time = 0;

    const result = await copyStateDatabase(source, target, {
      nowMs: (): number => {
        time += STATE_BACKUP_TIME_LIMIT_MS + 1;
        return time;
      },
    });

    expect(result).toEqual({ outcome: 'refused', reason: 'copy-failed' });
    expect(existsSync(target)).toBe(false);
    expect(STATE_BACKUP_TIME_LIMIT_MS).toBe(300_000);
    // The same copy without the limit is made: the limit is what refused this one.
    await expect(copyStateDatabase(source, join(dir, 'within.db'))).resolves.toMatchObject({
      outcome: 'copied',
    });
  });
});
