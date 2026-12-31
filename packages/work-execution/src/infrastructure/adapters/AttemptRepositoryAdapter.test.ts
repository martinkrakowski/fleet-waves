import { createHash } from 'node:crypto';
import { promises as fs } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { AttemptRecord } from '../../domain/execution-records.js';
import {
  AttemptRevisionConflictError,
  nextAttemptRevision,
} from '../../application/ports/out/AttemptRepositoryPort.out-port.js';
import {
  ATTEMPT_STORE_MAX_BYTES,
  AttemptRepositoryAdapter,
  parseVersionedAttemptStateRecord,
} from './AttemptRepositoryAdapter.adapter.js';
import { StateFileUnreadableError, StateFileUnreadableReadOnlyError } from './file-store.js';

describe('AttemptRepositoryAdapter cross-process safe persistence', () => {
  let tempDir: string;

  beforeEach(async () => {
    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'fleet-attempt-repo-test-'));
  });

  afterEach(async () => {
    await fs.rm(tempDir, { recursive: true, force: true }).catch(() => {});
  });

  it('preserves both records when two adapter instances concurrently save to the same stateDir', async () => {
    const adapterA = new AttemptRepositoryAdapter({ stateDir: tempDir });
    const adapterB = new AttemptRepositoryAdapter({ stateDir: tempDir });

    const attempt1: AttemptRecord = {
      id: 'att-1',
      workOrderId: 'wo-1',
      kind: 'initial',
      fixNumber: 0,
      priorAttemptId: null,
      worktreePath: '/tmp/worktree-1',
      baseCommit: 'commit-1',
      state: 'running',
      outcome: null,
      briefDigest: 'digest-1',
      briefPackagePath: null,
      sessionId: 'ses-1',
      completionReceipt: null,
      artifacts: null,
      createdAtIso: '2026-10-15T10:00:00.000Z',
      updatedAtIso: '2026-10-15T10:00:00.000Z',
    };

    const attempt2: AttemptRecord = {
      id: 'att-2',
      workOrderId: 'wo-1',
      kind: 'initial',
      fixNumber: 0,
      priorAttemptId: null,
      worktreePath: '/tmp/worktree-2',
      baseCommit: 'commit-2',
      state: 'running',
      outcome: null,
      briefDigest: 'digest-2',
      briefPackagePath: null,
      sessionId: 'ses-2',
      completionReceipt: null,
      artifacts: null,
      createdAtIso: '2026-10-15T10:01:00.000Z',
      updatedAtIso: '2026-10-15T10:01:00.000Z',
    };

    // Both instances save different records
    await Promise.all([adapterA.saveAttempt(attempt1), adapterB.saveAttempt(attempt2)]);

    // Both records must survive in both instances
    const found1FromA = await adapterA.findAttemptById('att-1');
    const found2FromA = await adapterA.findAttemptById('att-2');
    const found1FromB = await adapterB.findAttemptById('att-1');
    const found2FromB = await adapterB.findAttemptById('att-2');

    expect(found1FromA?.id).toBe('att-1');
    expect(found2FromA?.id).toBe('att-2');
    expect(found1FromB?.id).toBe('att-1');
    expect(found2FromB?.id).toBe('att-2');

    const allAttempts = await adapterA.listAllAttempts();
    expect(allAttempts.map((a) => a.id).sort()).toEqual(['att-1', 'att-2']);
  });

  it('throws and preserves file content when saving to a corrupt file', async () => {
    const filePath = path.join(tempDir, 'attempts.json');
    const corruptContent = '{ not valid json';
    await fs.writeFile(filePath, corruptContent, 'utf8');

    const adapter = new AttemptRepositoryAdapter({ stateDir: tempDir });
    const attempt: AttemptRecord = {
      id: 'att-corrupt',
      workOrderId: 'wo-1',
      kind: 'initial',
      fixNumber: 0,
      priorAttemptId: null,
      worktreePath: '/tmp/worktree-corrupt',
      baseCommit: 'commit-1',
      state: 'running',
      outcome: null,
      briefDigest: 'digest-1',
      briefPackagePath: null,
      sessionId: 'ses-1',
      completionReceipt: null,
      artifacts: null,
      createdAtIso: '2026-10-15T10:00:00.000Z',
      updatedAtIso: '2026-10-15T10:00:00.000Z',
    };

    await expect(adapter.saveAttempt(attempt)).rejects.toThrow();

    const contentAfter = await fs.readFile(filePath, 'utf8');
    expect(contentAfter).toBe(corruptContent);
  });
});

describe('AttemptRepositoryAdapter revision compare-and-swap', () => {
  let tempDir: string;

  beforeEach(async () => {
    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'fleet-attempt-repo-cas-test-'));
  });

  afterEach(async () => {
    await fs.rm(tempDir, { recursive: true, force: true }).catch(() => {});
  });

  function makeAttempt(overrides: Partial<AttemptRecord> = {}): AttemptRecord {
    return {
      id: 'att-1',
      workOrderId: 'wo-1',
      kind: 'initial',
      fixNumber: 0,
      priorAttemptId: null,
      worktreePath: '/tmp/worktree-1',
      baseCommit: 'commit-1',
      state: 'dispatching',
      outcome: null,
      briefDigest: 'digest-1',
      briefPackagePath: null,
      sessionId: null,
      completionReceipt: null,
      artifacts: null,
      createdAtIso: '2026-10-15T10:00:00.000Z',
      updatedAtIso: '2026-10-15T10:00:00.000Z',
      ...overrides,
    };
  }

  function makeRepo(useStateDir: boolean): AttemptRepositoryAdapter {
    return useStateDir ? new AttemptRepositoryAdapter({ stateDir: tempDir }) : new AttemptRepositoryAdapter();
  }

  const modes = [
    { label: 'in-memory', useStateDir: false },
    { label: 'stateDir', useStateDir: true },
  ] as const;

  for (const mode of modes) {
    it(`creates at revision 0 then updates at revision 1 (${mode.label})`, async () => {
      const adapter = makeRepo(mode.useStateDir);
      await adapter.saveAttempt(makeAttempt());

      const created = await adapter.findAttemptById('att-1');
      expect(created?.revision).toBe(0);

      await adapter.saveAttempt({
        ...created!,
        state: 'running',
        sessionId: 'ses-1',
        revision: nextAttemptRevision(created!),
      });

      const updated = await adapter.findAttemptById('att-1');
      expect(updated?.revision).toBe(1);
      expect(updated?.state).toBe('running');
      expect(updated?.sessionId).toBe('ses-1');
    });

    it(`a stale writer that never saw the update conflicts with expected and actual (${mode.label})`, async () => {
      const adapter = makeRepo(mode.useStateDir);
      await adapter.saveAttempt(makeAttempt());
      const created = (await adapter.findAttemptById('att-1'))!;
      await adapter.saveAttempt({
        ...created,
        state: 'running',
        sessionId: 'ses-1',
        revision: nextAttemptRevision(created),
      });

      // Writer B read the record at revision 0 and sends revision 1, but the
      // store is already at revision 1.
      await expect(
        adapter.saveAttempt({ ...created, state: 'cancelled', revision: 1 }),
      ).rejects.toSatisfy(
        (error: unknown) =>
          error instanceof AttemptRevisionConflictError &&
          error.attemptId === 'att-1' &&
          error.expectedRevision === 1 &&
          error.actualRevision === 1,
      );
    });

    it(`a skipped revision (3 over stored 1) conflicts (${mode.label})`, async () => {
      const adapter = makeRepo(mode.useStateDir);
      await adapter.saveAttempt(makeAttempt());
      const created = (await adapter.findAttemptById('att-1'))!;
      await adapter.saveAttempt({
        ...created,
        state: 'running',
        sessionId: 'ses-1',
        revision: nextAttemptRevision(created),
      });
      const stored = (await adapter.findAttemptById('att-1'))!;

      await expect(adapter.saveAttempt({ ...stored, revision: 3 })).rejects.toSatisfy(
        (error: unknown) =>
          error instanceof AttemptRevisionConflictError &&
          error.expectedRevision === 1 &&
          error.actualRevision === 3,
      );
    });

    it(`names the stored revision and the required write revision in the conflict message (${mode.label})`, async () => {
      const adapter = makeRepo(mode.useStateDir);
      await adapter.saveAttempt(makeAttempt());
      const created = (await adapter.findAttemptById('att-1'))!;
      await adapter.saveAttempt({
        ...created,
        state: 'running',
        sessionId: 'ses-1',
        revision: nextAttemptRevision(created),
      });
      const stored = (await adapter.findAttemptById('att-1'))!;

      await expect(adapter.saveAttempt({ ...stored, revision: 3 })).rejects.toSatisfy(
        (error: unknown) =>
          error instanceof AttemptRevisionConflictError &&
          error.message ===
            'Stale attempt revision for att-1: stored 1, write must be 2, got 3',
      );
    });

    it(`still guards immutable identity before revision checks (${mode.label})`, async () => {
      const adapter = makeRepo(mode.useStateDir);
      await adapter.saveAttempt(makeAttempt());
      const created = (await adapter.findAttemptById('att-1'))!;

      // The revision would be valid; the identity mutation must still refuse.
      await expect(
        adapter.saveAttempt({ ...created, workOrderId: 'wo-other', revision: 1 }),
      ).rejects.toThrow('Immutable attempt identity changed for att-1: workOrderId');
    });
  }

  it('reads a legacy on-disk record without a revision as 0 and accepts revision 1 (stateDir)', async () => {
    const legacy = makeAttempt({ state: 'running', sessionId: 'ses-legacy' });
    await fs.writeFile(path.join(tempDir, 'attempts.json'), JSON.stringify([legacy]), 'utf8');

    const adapter = makeRepo(true);
    const loaded = await adapter.findAttemptById('att-1');
    expect(loaded?.revision).toBe(0);

    await expect(
      adapter.saveAttempt({ ...loaded!, state: 'ended', revision: nextAttemptRevision(loaded!) }),
    ).resolves.not.toThrow();

    const saved = await adapter.findAttemptById('att-1');
    expect(saved?.revision).toBe(1);
    expect(saved?.state).toBe('ended');
  });
});

describe('AttemptRepositoryAdapter quarantines unreadable state files', () => {
  let tempDir: string;

  beforeEach(async () => {
    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'fleet-attempt-quarantine-test-'));
  });

  afterEach(async () => {
    await fs.rm(tempDir, { recursive: true, force: true }).catch(() => {});
  });

  function makeAttempt(overrides: Partial<AttemptRecord> = {}): AttemptRecord {
    return {
      id: 'att-1',
      workOrderId: 'wo-1',
      kind: 'initial',
      fixNumber: 0,
      priorAttemptId: null,
      worktreePath: '/tmp/worktree-1',
      baseCommit: 'commit-1',
      state: 'dispatching',
      outcome: null,
      briefDigest: 'digest-1',
      briefPackagePath: null,
      sessionId: null,
      completionReceipt: null,
      artifacts: null,
      createdAtIso: '2026-10-15T10:00:00.000Z',
      updatedAtIso: '2026-10-15T10:00:00.000Z',
      ...overrides,
    };
  }

  const attemptsPath = () => path.join(tempDir, 'attempts.json');
  const quarantineDir = () => path.join(tempDir, 'quarantine');

  it('throws StateFileUnreadableError and quarantines garbage bytes', async () => {
    await fs.writeFile(attemptsPath(), '{ not valid json', 'utf8');
    const adapter = new AttemptRepositoryAdapter({ stateDir: tempDir });
    await expect(adapter.listAllAttempts()).rejects.toBeInstanceOf(StateFileUnreadableError);
    expect(await fs.readdir(quarantineDir())).toHaveLength(1);
  });

  it('throws StateFileUnreadableError and quarantines a wrong top-level shape', async () => {
    await fs.writeFile(attemptsPath(), JSON.stringify({ not: 'a list' }), 'utf8');
    const adapter = new AttemptRepositoryAdapter({ stateDir: tempDir });
    await expect(adapter.listAllAttempts()).rejects.toBeInstanceOf(StateFileUnreadableError);
    expect(await fs.readdir(quarantineDir())).toHaveLength(1);
  });

  it('throws StateFileUnreadableError instead of skipping a record that fails validation', async () => {
    await fs.writeFile(
      attemptsPath(),
      JSON.stringify([makeAttempt(), { id: 'broken', workOrderId: 42 }]),
      'utf8',
    );
    const adapter = new AttemptRepositoryAdapter({ stateDir: tempDir });
    await expect(adapter.listAllAttempts()).rejects.toBeInstanceOf(StateFileUnreadableError);
    expect(await fs.readdir(quarantineDir())).toHaveLength(1);
  });

  it('refuses a corrupt stored handoff and keeps a valid one on load', async () => {
    for (const handoff of ['x', 7, [], { barePath: 1 }]) {
      await fs.writeFile(attemptsPath(), JSON.stringify([makeAttempt({ handoff } as unknown as Partial<AttemptRecord>)]), 'utf8');
      const adapter = new AttemptRepositoryAdapter({ stateDir: tempDir });
      await expect(adapter.listAllAttempts()).rejects.toBeInstanceOf(StateFileUnreadableError);
    }
    const valid = {
      laneHost: { kind: 'opencode', remotePort: null, host: 'h1', hostName: null, agent: null, model: null, variant: null },
      laneWorktreePath: '/srv/wt/a',
      bareClonePath: '/srv/relay.git',
      expectedParentHead: 'a'.repeat(40),
      preGuardVerifiedAtIso: null,
      postGuardVerifiedAtIso: null,
      fetchedHeadCommit: null,
    };
    await fs.writeFile(attemptsPath(), JSON.stringify([makeAttempt({ handoff: valid } as unknown as Partial<AttemptRecord>)]), 'utf8');
    const loaded = await new AttemptRepositoryAdapter({ stateDir: tempDir }).listAllAttempts();
    expect(loaded[0]?.handoff).toEqual(valid);
  });

  it('throws and leaves the bytes unchanged when a save reads an unreadable file', async () => {
    const garbage = '{ not valid json';
    await fs.writeFile(attemptsPath(), garbage, 'utf8');
    const before = createHash('sha256').update(await fs.readFile(attemptsPath())).digest('hex');
    const adapter = new AttemptRepositoryAdapter({ stateDir: tempDir });
    await expect(adapter.saveAttempt(makeAttempt({ id: 'att-corrupt' }))).rejects.toBeInstanceOf(
      StateFileUnreadableError,
    );
    const after = createHash('sha256').update(await fs.readFile(attemptsPath())).digest('hex');
    expect(after).toBe(before);
  });

  it('rejects saveAttempt with StateFileUnreadableError, keeps SHA-256 unchanged, and writes one quarantine copy when the file holds one valid and one invalid record', async () => {
    await fs.writeFile(
      attemptsPath(),
      JSON.stringify([makeAttempt(), { id: 'broken', workOrderId: 42 }]),
      'utf8',
    );
    const before = createHash('sha256').update(await fs.readFile(attemptsPath())).digest('hex');
    const adapter = new AttemptRepositoryAdapter({ stateDir: tempDir });
    await expect(adapter.saveAttempt(makeAttempt({ id: 'att-2' }))).rejects.toBeInstanceOf(
      StateFileUnreadableError,
    );
    const after = createHash('sha256').update(await fs.readFile(attemptsPath())).digest('hex');
    expect(after).toBe(before);
    expect(await fs.readdir(quarantineDir())).toHaveLength(1);
  });
});

describe('AttemptRepositoryAdapter in-memory handoff isolation', () => {
  const base: AttemptRecord = {
    id: 'att-h',
    workOrderId: 'wo-h',
    kind: 'initial',
    fixNumber: 0,
    priorAttemptId: null,
    worktreePath: '/tmp/wt-h',
    baseCommit: 'c',
    state: 'running',
    outcome: null,
    briefDigest: 'd',
    briefPackagePath: null,
    sessionId: 's',
    completionReceipt: null,
    artifacts: null,
    createdAtIso: '2026-10-15T10:00:00.000Z',
    updatedAtIso: '2026-10-15T10:00:00.000Z',
  };

  it('does not let a caller mutate a stored handoff after save or after load', async () => {
    const adapter = new AttemptRepositoryAdapter();
    const handoff = {
      laneHost: { kind: 'opencode', remotePort: null, host: 'h1', hostName: null, agent: null, model: null, variant: null },
      laneWorktreePath: '/srv/wt/a',
      bareClonePath: '/srv/relay.git',
      expectedParentHead: 'a'.repeat(40),
      preGuardVerifiedAtIso: null,
      postGuardVerifiedAtIso: null,
      fetchedHeadCommit: null,
    } as unknown as NonNullable<AttemptRecord['handoff']>;
    await adapter.saveAttempt({ ...base, handoff });
    (handoff as { laneWorktreePath: string }).laneWorktreePath = '/mutated';
    (handoff.laneHost as { host: string | null }).host = 'mutated';
    const loaded = await adapter.findAttemptById('att-h');
    expect(loaded?.handoff?.laneWorktreePath).toBe('/srv/wt/a');
    expect(loaded?.handoff?.laneHost.host).toBe('h1');
    (loaded!.handoff!.laneHost as { host: string | null }).host = 'mutated-2';
    const again = (await adapter.listAttemptsByWorkOrder('wo-h'))[0];
    expect(again?.handoff?.laneHost.host).toBe('h1');
  });
});

describe('AttemptRepositoryAdapter parsed-snapshot reuse', () => {
  let tempDir: string;
  const base: AttemptRecord = {
    id: 'att-c1',
    workOrderId: 'wo-c',
    kind: 'initial',
    fixNumber: 0,
    priorAttemptId: null,
    worktreePath: '/tmp/wt-c',
    baseCommit: 'commit-c',
    state: 'running',
    outcome: null,
    briefDigest: 'digest-c',
    briefPackagePath: null,
    sessionId: 'ses-c',
    completionReceipt: null,
    artifacts: null,
    createdAtIso: '2026-10-15T10:00:00.000Z',
    updatedAtIso: '2026-10-15T10:00:00.000Z',
  };

  beforeEach(async () => {
    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'fleet-attempt-cache-test-'));
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    vi.useRealTimers();
    await fs.rm(tempDir, { recursive: true, force: true }).catch(() => {});
  });

  it('parses an unchanged file once across many reads', async () => {
    const adapter = new AttemptRepositoryAdapter({ stateDir: tempDir });
    await adapter.saveAttempt(base);
    await adapter.findAttemptById('att-c1');
    const parse = vi.spyOn(JSON, 'parse');
    for (let i = 0; i < 5; i += 1) {
      await adapter.findAttemptById('att-c1');
      await adapter.listAttemptsByWorkOrder('wo-c');
      await adapter.listAllAttempts();
    }
    expect(parse.mock.calls.filter(([text]) => typeof text === 'string' && text.startsWith('['))).toHaveLength(0);
  });

  /** How many of the calls parsed a whole store file (a JSON list). */
  const wholeFileParses = (calls: readonly (readonly unknown[])[]): number =>
    calls.filter(([text]) => typeof text === 'string' && text.startsWith('[')).length;

  it('does not parse the file again across many saves of its own, each followed by reads', async () => {
    const adapter = new AttemptRepositoryAdapter({ stateDir: tempDir });
    const other: AttemptRecord = { ...base, id: 'att-c2' };
    await adapter.saveAttempt(base);
    await adapter.saveAttempt(other);
    const parse = vi.spyOn(JSON, 'parse');
    for (let revision = 1; revision <= 5; revision += 1) {
      const updatedAtIso = `2026-10-15T10:00:0${revision}.000Z`;
      await adapter.saveAttempt({ ...base, revision, updatedAtIso });
      expect((await adapter.findAttemptById('att-c1'))?.updatedAtIso).toBe(updatedAtIso);
      expect((await adapter.listAllAttempts()).map((record) => record.id)).toEqual(['att-c1', 'att-c2']);
    }
    expect(wholeFileParses(parse.mock.calls)).toBe(0);
  });

  it('a read that a save overtakes parses nothing again, and the read after it sees the save', async () => {
    const adapter = new AttemptRepositoryAdapter({ stateDir: tempDir });
    await adapter.saveAttempt(base);
    await adapter.findAttemptById('att-c1');
    const parse = vi.spyOn(JSON, 'parse');
    let release = (): void => undefined;
    const released = new Promise<void>((resolve) => {
      release = resolve;
    });
    let bytesRead = (): void => undefined;
    const holding = new Promise<void>((resolve) => {
      bytesRead = resolve;
    });
    const realOpen = fs.open.bind(fs);
    // The read has its bytes when it closes the file; it is held there until the save is done.
    vi.spyOn(fs, 'open').mockImplementationOnce(async (...args: Parameters<typeof fs.open>) => {
      const handle = await realOpen(...args);
      const close = handle.close.bind(handle);
      handle.close = async () => {
        await close();
        bytesRead();
        await released;
      };
      return handle;
    });
    const overtaken = adapter.findAttemptById('att-c1');
    await holding;
    await adapter.saveAttempt({ ...base, revision: 1, state: 'ended' });
    release();
    expect((await overtaken)?.state).toBe('running');
    expect((await adapter.findAttemptById('att-c1'))?.state).toBe('ended');
    expect(wholeFileParses(parse.mock.calls)).toBe(0);
  });

  it('answers after its own save exactly what a fresh parse of the file answers', async () => {
    const adapter = new AttemptRepositoryAdapter({ stateDir: tempDir });
    await adapter.saveAttempt({ ...base, id: 'att-c0' });
    const input = {
      ...base,
      stopReason: undefined,
      runner: { host: 'lane-host', agent: 'lane', model: 'model-example-1' },
      artifacts: { a: 1 },
    } as unknown as AttemptRecord;
    await adapter.saveAttempt(input);
    (input.artifacts as unknown as { a: number }).a = 99;
    const kept = await adapter.listAllAttempts();
    const file = path.join(tempDir, 'attempts.json');
    const freshDir = path.join(tempDir, 'fresh');
    await fs.mkdir(freshDir);
    await fs.copyFile(file, path.join(freshDir, 'attempts.json'));
    expect(kept).toStrictEqual(await new AttemptRepositoryAdapter({ stateDir: freshDir }).listAllAttempts());
    expect(kept).toHaveLength(2);
  });

  it('reads what another process wrote right after its own save, even at the same size', async () => {
    const adapter = new AttemptRepositoryAdapter({ stateDir: tempDir });
    const file = path.join(tempDir, 'attempts.json');
    await adapter.saveAttempt(base);
    const text = await fs.readFile(file, 'utf8');
    await fs.writeFile(file, text.replace('10:00:00.000Z",\n    "schema', '10:00:07.000Z",\n    "schema'), 'utf8');
    expect((await fs.stat(file)).size).toBe(Buffer.byteLength(text, 'utf8'));
    expect((await adapter.findAttemptById('att-c1'))?.updatedAtIso).toBe('2026-10-15T10:00:07.000Z');
    // The next save of this process builds on that write, and is refused when it does not.
    await fs.writeFile(file, text.replace('"revision": 0', '"revision": 4'), 'utf8');
    await expect(adapter.saveAttempt({ ...base, revision: 1 })).rejects.toBeInstanceOf(AttemptRevisionConflictError);
    await adapter.saveAttempt({ ...base, revision: 5, state: 'ended' });
    expect((await adapter.findAttemptById('att-c1'))?.state).toBe('ended');
  });

  it('sees an external write between two reads, even one of the same size', async () => {
    const adapter = new AttemptRepositoryAdapter({ stateDir: tempDir });
    const other = new AttemptRepositoryAdapter({ stateDir: tempDir });
    await adapter.saveAttempt(base);
    expect((await adapter.findAttemptById('att-c1'))?.state).toBe('running');
    await other.saveAttempt({ ...base, revision: 1, state: 'ended', updatedAtIso: '2026-10-15T10:00:01.000Z' });
    expect((await adapter.findAttemptById('att-c1'))?.state).toBe('ended');
    const file = path.join(tempDir, 'attempts.json');
    const text = await fs.readFile(file, 'utf8');
    const sameSize = text.replace('10:00:01.000Z', '10:00:02.000Z');
    await fs.writeFile(file, sameSize, 'utf8');
    expect((await fs.stat(file)).size).toBe(Buffer.byteLength(text, 'utf8'));
    expect((await adapter.findAttemptById('att-c1'))?.updatedAtIso).toBe('2026-10-15T10:00:02.000Z');
    await fs.writeFile(file, text.replace('"ended"', '"cancelled"'), 'utf8');
    expect((await adapter.findAttemptById('att-c1'))?.state).toBe('cancelled');
  });

  it('a caller mutating a returned record never changes what the next read returns', async () => {
    const adapter = new AttemptRepositoryAdapter({ stateDir: tempDir });
    await adapter.saveAttempt({ ...base, artifacts: { a: 1 } as unknown as AttemptRecord['artifacts'] });
    const first = (await adapter.findAttemptById('att-c1'))!;
    (first as { state: string }).state = 'mutated';
    (first.artifacts as unknown as { a: number }).a = 99;
    const listed = (await adapter.listAllAttempts())[0]!;
    (listed as { state: string }).state = 'mutated-2';
    const again = (await adapter.findAttemptById('att-c1'))!;
    expect(again.state).toBe('running');
    expect((again.artifacts as unknown as { a: number }).a).toBe(1);
    expect((await adapter.listAttemptsByWorkOrder('wo-c'))[0]!.state).toBe('running');
  });

  it('a failed write leaves the prior content readable and the next write builds on it', async () => {
    const adapter = new AttemptRepositoryAdapter({ stateDir: tempDir });
    await adapter.saveAttempt(base);
    await adapter.findAttemptById('att-c1');
    await fs.chmod(tempDir, 0o555);
    try {
      let refused = false;
      try {
        await adapter.saveAttempt({ ...base, revision: 1, state: 'ended' });
      } catch {
        refused = true;
      }
      if (!refused) {
        return; // privileged runner: directory mode is not enforced
      }
    } finally {
      await fs.chmod(tempDir, 0o755);
    }
    expect((await adapter.findAttemptById('att-c1'))?.state).toBe('running');
    await adapter.saveAttempt({ ...base, revision: 1, state: 'ended' });
    expect((await adapter.findAttemptById('att-c1'))?.state).toBe('ended');
  });

  it('does not re-read a file that has been untouched for a while, and sees the next rewrite', async () => {
    const adapter = new AttemptRepositoryAdapter({ stateDir: tempDir });
    const other = new AttemptRepositoryAdapter({ stateDir: tempDir });
    await adapter.saveAttempt(base);
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(Date.now() + 60_000);
    expect((await adapter.findAttemptById('att-c1'))?.state).toBe('running');
    const read = vi.spyOn(fs, 'open');
    for (let i = 0; i < 3; i += 1) {
      await adapter.findAttemptById('att-c1');
    }
    expect(read).not.toHaveBeenCalled();
    read.mockRestore();
    await other.saveAttempt({ ...base, revision: 1, state: 'ended' });
    expect((await adapter.findAttemptById('att-c1'))?.state).toBe('ended');
  });

  it('still compares bytes for a file changed within the last seconds', async () => {
    const adapter = new AttemptRepositoryAdapter({ stateDir: tempDir });
    await adapter.saveAttempt(base);
    await adapter.findAttemptById('att-c1');
    const read = vi.spyOn(fs, 'open');
    await adapter.findAttemptById('att-c1');
    expect(read).toHaveBeenCalled();
  });

  it('a save reads the file under the lock instead of trusting a settled identity', async () => {
    const adapter = new AttemptRepositoryAdapter({ stateDir: tempDir });
    await adapter.saveAttempt(base);
    const file = path.join(tempDir, 'attempts.json');
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      vi.setSystemTime(Date.now() + 60_000);
      expect((await adapter.findAttemptById('att-c1'))?.state).toBe('running');
      const settledIdentity = await fs.stat(file, { bigint: true });
      // Another writer replaces the file with one more record, behind this adapter's back.
      const records = JSON.parse(await fs.readFile(file, 'utf8')) as AttemptRecord[];
      records.push({ ...records[0]!, id: 'att-c2', baseCommit: 'commit-c2' });
      await fs.writeFile(file, `${JSON.stringify(records, null, 2)}\n`, 'utf8');
      const realStat = fs.stat.bind(fs) as (...args: unknown[]) => Promise<unknown>;
      vi.spyOn(fs, 'stat').mockImplementation(((target: unknown, options?: { bigint?: boolean }) =>
        String(target) === file && options?.bigint === true ? Promise.resolve(settledIdentity) : realStat(target, options)) as never);
      // Even with the stale identity presented, the save must build on what is really in the file.
      await adapter.saveAttempt({ ...base, revision: 1, state: 'ended' });
    } finally {
      vi.restoreAllMocks();
      vi.useRealTimers();
    }
    const after = JSON.parse(await fs.readFile(file, 'utf8')) as AttemptRecord[];
    expect(after.map((record) => record.id).sort()).toEqual(['att-c1', 'att-c2']);
    expect(after.find((record) => record.id === 'att-c1')?.state).toBe('ended');
  });

  it('a save builds on a record another process wrote after this process last read', async () => {
    const adapter = new AttemptRepositoryAdapter({ stateDir: tempDir });
    const other = new AttemptRepositoryAdapter({ stateDir: tempDir });
    await adapter.saveAttempt(base);
    await adapter.findAttemptById('att-c1');
    await other.saveAttempt({ ...base, id: 'att-c2', baseCommit: 'commit-c2' });
    await adapter.saveAttempt({ ...base, revision: 1, state: 'ended' });
    expect((await other.findAttemptById('att-c2'))?.id).toBe('att-c2');
    expect((await other.findAttemptById('att-c1'))?.state).toBe('ended');
  });
});

describe('AttemptRepositoryAdapter handoff validation on save', () => {
  let tempDir: string;

  beforeEach(async () => {
    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'fleet-attempt-handoff-test-'));
  });

  afterEach(async () => {
    await fs.rm(tempDir, { recursive: true, force: true }).catch(() => {});
  });

  const base: AttemptRecord = {
    id: 'att-v',
    workOrderId: 'wo-v',
    kind: 'initial',
    fixNumber: 0,
    priorAttemptId: null,
    worktreePath: '/tmp/wt-v',
    baseCommit: 'c',
    state: 'running',
    outcome: null,
    briefDigest: 'd',
    briefPackagePath: null,
    sessionId: 's',
    completionReceipt: null,
    artifacts: null,
    createdAtIso: '2026-10-15T10:00:00.000Z',
    updatedAtIso: '2026-10-15T10:00:00.000Z',
  };

  const validHandoff = {
    laneHost: { kind: 'opencode', remotePort: null, host: 'h1', hostName: null, agent: null, model: null, variant: null },
    laneWorktreePath: '/srv/wt/a',
    bareClonePath: '/srv/relay.git',
    expectedParentHead: 'a'.repeat(40),
    preGuardVerifiedAtIso: null,
    postGuardVerifiedAtIso: null,
    fetchedHeadCommit: null,
  };

  const withHandoff = (handoff: unknown, id = base.id): AttemptRecord =>
    ({ ...base, id, handoff }) as unknown as AttemptRecord;

  const digest = async (file: string): Promise<string> =>
    createHash('sha256').update(await fs.readFile(file)).digest('hex');

  it('refuses saving an attempt with an invalid handoff before writing attempts.json', async () => {
    const target = path.join(tempDir, 'attempts.json');
    const adapter = new AttemptRepositoryAdapter({ stateDir: tempDir });
    await adapter.saveAttempt(withHandoff(validHandoff, 'att-ok'));
    const before = await digest(target);

    const invalid: unknown[] = [
      { ...validHandoff, laneHost: { ...validHandoff.laneHost, kind: 'agy' } },
      { ...validHandoff, laneHost: { ...validHandoff.laneHost, host: 'bad host' } },
      { ...validHandoff, laneWorktreePath: 'relative/path' },
      { ...validHandoff, laneWorktreePath: '/srv/relay.git/inner' },
      { ...validHandoff, expectedParentHead: 'nope' },
      { ...validHandoff, extra: true },
      { ...validHandoff, laneHost: null },
      'not-an-object',
    ];
    for (const handoff of invalid) {
      await expect(adapter.saveAttempt(withHandoff(handoff, 'att-bad'))).rejects.toThrow(/Invalid handoff/);
      expect(await digest(target)).toBe(before);
    }

    const reread = new AttemptRepositoryAdapter({ stateDir: tempDir });
    expect((await reread.listAllAttempts()).map((record) => record.id)).toEqual(['att-ok']);
    await expect(fs.readdir(path.join(tempDir, 'quarantine'))).rejects.toThrow();

    const inMemory = new AttemptRepositoryAdapter();
    await expect(inMemory.saveAttempt(withHandoff(invalid[0], 'att-mem'))).rejects.toThrow(/Invalid handoff/);
    expect(await inMemory.findAttemptById('att-mem')).toBeNull();
  });

  it('saves a handoff whose lane host has no hostName as null and keeps null and absent handoffs', async () => {
    const adapter = new AttemptRepositoryAdapter({ stateDir: tempDir });
    const laneHost = { kind: 'opencode', remotePort: null, host: 'h1', agent: null, model: null, variant: null };
    await adapter.saveAttempt(withHandoff({ ...validHandoff, laneHost }, 'att-a'));
    await adapter.saveAttempt(withHandoff(null, 'att-b'));
    await adapter.saveAttempt({ ...base, id: 'att-c' });

    const loaded = await new AttemptRepositoryAdapter({ stateDir: tempDir }).listAllAttempts();
    const byId = new Map(loaded.map((record) => [record.id, record]));
    expect(byId.get('att-a')?.handoff).toEqual(validHandoff);
    expect(byId.get('att-b')?.handoff).toBeNull();
    expect(byId.get('att-c')?.handoff).toBeUndefined();
  });

  it('judges the handoff on its JSON form: an undefined-valued optional key is dropped, not refused', async () => {
    const adapter = new AttemptRepositoryAdapter({ stateDir: tempDir });
    const laneHost = { ...validHandoff.laneHost, useFreeSeats: undefined };
    await adapter.saveAttempt(withHandoff({ ...validHandoff, laneHost }, 'att-u'));
    const loaded = await new AttemptRepositoryAdapter({ stateDir: tempDir }).findAttemptById('att-u');
    expect(loaded?.handoff).toEqual(validHandoff);
  });

  it('keeps hostName null across a reload when a save follows a cached read', async () => {
    const adapter = new AttemptRepositoryAdapter({ stateDir: tempDir });
    const laneHost = { kind: 'opencode', remotePort: null, host: 'h1', agent: null, model: null, variant: null };
    await adapter.saveAttempt(withHandoff({ ...validHandoff, laneHost }, 'att-r'));
    const cached = await adapter.findAttemptById('att-r');
    expect(cached?.handoff?.laneHost.hostName).toBeNull();
    await adapter.saveAttempt({ ...cached!, revision: 1, state: 'ended' });
    const reloaded = await new AttemptRepositoryAdapter({ stateDir: tempDir }).findAttemptById('att-r');
    expect(reloaded?.state).toBe('ended');
    expect(reloaded?.handoff?.laneHost.hostName).toBeNull();
  });
});

describe('AttemptRepositoryAdapter store limits and stored seat selection', () => {
  let tempDir: string;
  const target = () => path.join(tempDir, 'attempts.json');
  const quarantined = () => fs.readdir(path.join(tempDir, 'quarantine')).catch(() => []);

  beforeEach(async () => {
    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'fleet-attempt-limits-'));
  });

  afterEach(async () => {
    await fs.rm(tempDir, { recursive: true, force: true }).catch(() => {});
  });

  const seat = { role: 'fix', seatIndex: 2, seatId: 'seat-a', model: 'vendor/model', tool: null, variant: null, agent: null };

  const makeAttempt = (overrides: Record<string, unknown> = {}): AttemptRecord =>
    ({
      id: 'att-l',
      workOrderId: 'wo-l',
      kind: 'initial',
      fixNumber: 0,
      priorAttemptId: null,
      worktreePath: '/tmp/wt-l',
      baseCommit: 'c',
      state: 'running',
      outcome: null,
      briefDigest: 'd',
      briefPackagePath: null,
      sessionId: 's',
      completionReceipt: null,
      artifacts: null,
      createdAtIso: '2026-10-15T10:00:00.000Z',
      updatedAtIso: '2026-10-15T10:00:00.000Z',
      ...overrides,
    }) as unknown as AttemptRecord;

  const invalidSeats: readonly unknown[] = [
    'seat-a',
    7,
    [],
    {},
    { ...seat, role: 'owner' },
    { ...seat, seatIndex: -1 },
    { ...seat, seatIndex: '2' },
    { ...seat, seatId: '' },
    { ...seat, model: 3 },
    { ...seat, tool: undefined },
    { ...seat, ticket: -1 },
    { ...seat, availableCount: 0 },
  ];

  it('refuses a file over the default limit without reading, copying or overwriting it', async () => {
    await fs.writeFile(target(), '');
    await fs.truncate(target(), ATTEMPT_STORE_MAX_BYTES + 1);
    const adapter = new AttemptRepositoryAdapter({ stateDir: tempDir });
    await expect(adapter.listAllAttempts()).rejects.toMatchObject({
      name: 'StateFileUnreadableError',
      quarantinePath: null,
      detail: `exceeds ${ATTEMPT_STORE_MAX_BYTES} bytes`,
    });
    await expect(adapter.saveAttempt(makeAttempt())).rejects.toBeInstanceOf(StateFileUnreadableError);
    await expect(new AttemptRepositoryAdapter({ stateDir: tempDir, readOnly: true }).listAllAttempts()).rejects.toBeInstanceOf(
      StateFileUnreadableReadOnlyError,
    );
    expect((await fs.stat(target())).size).toBe(ATTEMPT_STORE_MAX_BYTES + 1);
    expect(await quarantined()).toEqual([]);
  });

  it('reads a file of exactly the limit and refuses one byte more', async () => {
    const bytes = Buffer.from(JSON.stringify([makeAttempt()]), 'utf8');
    await fs.writeFile(target(), bytes);
    const exact = new AttemptRepositoryAdapter({ stateDir: tempDir, maxBytes: bytes.length });
    expect((await exact.listAllAttempts()).map((record) => record.id)).toEqual(['att-l']);
    await fs.appendFile(target(), '\n');
    await expect(exact.listAllAttempts()).rejects.toMatchObject({ detail: `exceeds ${bytes.length} bytes` });
  });

  it('refuses a save that would grow the file past the limit and leaves the file as it was', async () => {
    await new AttemptRepositoryAdapter({ stateDir: tempDir }).saveAttempt(makeAttempt());
    const before = await fs.readFile(target());
    const adapter = new AttemptRepositoryAdapter({ stateDir: tempDir, maxBytes: before.length });
    await expect(adapter.saveAttempt(makeAttempt({ id: 'att-m' }))).rejects.toThrow(/att-m was not saved/);
    expect(await fs.readFile(target())).toEqual(before);
    expect((await adapter.listAllAttempts()).map((record) => record.id)).toEqual(['att-l']);
  });

  it('refuses a store file that is a symbolic link', async () => {
    const elsewhere = path.join(tempDir, 'elsewhere.json');
    await fs.writeFile(elsewhere, JSON.stringify([makeAttempt()]), 'utf8');
    await fs.symlink(elsewhere, target());
    await expect(new AttemptRepositoryAdapter({ stateDir: tempDir }).listAllAttempts()).rejects.toMatchObject({
      detail: 'not a regular file',
    });
    expect(await quarantined()).toEqual([]);
  });

  it('refuses a malformed stored seat selection and keeps valid, null and absent ones', async () => {
    for (const seatSelection of invalidSeats) {
      await fs.writeFile(target(), JSON.stringify([makeAttempt({ seatSelection })]), 'utf8');
      await expect(new AttemptRepositoryAdapter({ stateDir: tempDir }).listAllAttempts()).rejects.toBeInstanceOf(
        StateFileUnreadableError,
      );
    }
    const rotated = { ...seat, ticket: 4, availableCount: 3 };
    const stored = [
      makeAttempt({ id: 'att-1', seatSelection: seat }),
      makeAttempt({ id: 'att-2', seatSelection: rotated }),
      makeAttempt({ id: 'att-3', seatSelection: null }),
      makeAttempt({ id: 'att-4' }),
    ];
    await fs.writeFile(target(), JSON.stringify(stored), 'utf8');
    const loaded = await new AttemptRepositoryAdapter({ stateDir: tempDir }).listAllAttempts();
    expect(new Map(loaded.map((record) => [record.id, record.seatSelection]))).toEqual(
      new Map<string, unknown>([['att-1', seat], ['att-2', rotated], ['att-3', null], ['att-4', undefined]]),
    );
  });

  it('never saves a seat selection the next read would refuse', async () => {
    const adapter = new AttemptRepositoryAdapter({ stateDir: tempDir });
    await adapter.saveAttempt(makeAttempt({ seatSelection: seat }));
    const before = await fs.readFile(target());
    for (const seatSelection of invalidSeats) {
      await expect(adapter.saveAttempt(makeAttempt({ id: 'att-bad', seatSelection }))).rejects.toThrow(/Invalid seat selection/);
    }
    expect(await fs.readFile(target())).toEqual(before);
    expect((await new AttemptRepositoryAdapter({ stateDir: tempDir }).listAllAttempts())[0]?.seatSelection).toEqual(seat);
  });

  const usageWith = (tokensTotal: unknown) => ({ source: 'agy-run', sessionId: 'ses-1', tokensTotal });

  async function loadStored(text: string): Promise<Map<string, AttemptRecord>> {
    await fs.writeFile(target(), text, 'utf8');
    const loaded = await new AttemptRepositoryAdapter({ stateDir: tempDir }).listAllAttempts();
    return new Map(loaded.map((record) => [record.id, record]));
  }

  it('keeps a good stored agy-run measurement and drops a malformed one', async () => {
    const stored = [
      { ...makeAttempt({ id: 'good' }), agyRunUsage: { tokensTotal: 120, wallSeconds: 3.5, extra: 1 } },
      { ...makeAttempt({ id: 'numbers' }), agyRunUsage: { tokensTotal: -1, wallSeconds: 'x' } },
      { ...makeAttempt({ id: 'text' }), agyRunUsage: 'agy' },
      { ...makeAttempt({ id: 'list' }), agyRunUsage: [1, 2] },
      { ...makeAttempt({ id: 'null' }), agyRunUsage: null },
    ];
    const loaded = await loadStored(JSON.stringify(stored));

    expect(loaded.size).toBe(5);
    expect(loaded.get('good')?.agyRunUsage).toStrictEqual({ tokensTotal: 120, wallSeconds: 3.5 });
    expect(loaded.get('numbers')?.agyRunUsage).toStrictEqual({ tokensTotal: null, wallSeconds: null });
    for (const id of ['text', 'list', 'null']) {
      expect(loaded.get(id)).not.toHaveProperty('agyRunUsage');
    }
  });

  it('keeps a good stored usage tokensTotal and drops a malformed one', async () => {
    const stored = [
      { ...makeAttempt({ id: 'good' }), usage: usageWith(120) },
      { ...makeAttempt({ id: 'negative' }), usage: usageWith(-1) },
      { ...makeAttempt({ id: 'text' }), usage: usageWith('120') },
      { ...makeAttempt({ id: 'null' }), usage: usageWith(null) },
      { ...makeAttempt({ id: 'infinite' }), usage: usageWith('INFINITE') },
    ];
    // `1e999` is valid JSON text that parses to a number that is not finite.
    const loaded = await loadStored(JSON.stringify(stored).replace('"INFINITE"', '1e999'));

    expect(loaded.size).toBe(5);
    expect(loaded.get('good')?.usage).toStrictEqual(usageWith(120));
    for (const id of ['negative', 'text', 'null', 'infinite']) {
      expect(loaded.get(id)?.usage).toStrictEqual({ source: 'agy-run', sessionId: 'ses-1' });
    }
  });

  it('reads an attempt without the agy-run fields back as it was stored', async () => {
    const stored = [
      { ...makeAttempt({ id: 'bare' }), schemaVersion: 1, revision: 0 },
      {
        ...makeAttempt({ id: 'other' }),
        schemaVersion: 1,
        revision: 0,
        usage: { source: 'unlisted-source', sessionId: 'ses-1' },
      },
    ];
    const loaded = await loadStored(JSON.stringify(stored));

    expect([loaded.get('bare'), loaded.get('other')]).toStrictEqual(stored);
  });
});

describe('AttemptRepositoryAdapter stored field rules', () => {
  let tempDir: string;

  beforeEach(async () => {
    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'fleet-attempt-fields-test-'));
  });

  afterEach(async () => {
    await fs.rm(tempDir, { recursive: true, force: true });
  });

  const complete: Record<string, unknown> = {
    id: 'att-1',
    workOrderId: 'wo-1',
    kind: 'fix',
    state: 'ended',
    outcome: 'done',
    stopReason: 'timeout',
    worktreePath: '/tmp/worktree-1',
    baseCommit: 'commit-1',
    createdAtIso: '2026-10-15T10:00:00.000Z',
    updatedAtIso: '2026-10-15T10:00:00.000Z',
    priorAttemptId: null,
    resumedFromHead: 'a'.repeat(40),
    sessionId: 'ses-1',
    briefDigest: 'digest-1',
    briefPackagePath: 'brief/path',
    fixNumber: 1,
    dispatchRevision: 0,
    completionReceipt: { any: 1 },
    artifacts: { any: 1 },
    usage: { any: 1 },
    runner: { host: 'h1', kind: 'opencode', remotePort: null, hostName: null },
  };

  const nullable = [
    'outcome',
    'priorAttemptId',
    'sessionId',
    'briefDigest',
    'briefPackagePath',
    'completionReceipt',
    'artifacts',
    'usage',
    'runner',
  ];

  const enumBad = ['other', '', 7, {}];
  const stringBad = [7, true, {}, ['x']];
  const countBad = [-1, 1.5, '1', null];
  const objectBad = ['x', 7, false, [], [{ any: 1 }]];
  const wrong: Readonly<Record<string, readonly unknown[]>> = {
    id: [...stringBad, null],
    workOrderId: [...stringBad, null],
    kind: [...enumBad, null],
    state: [...enumBad, null],
    outcome: enumBad,
    stopReason: [...enumBad, null],
    worktreePath: [...stringBad, null],
    baseCommit: [...stringBad, null],
    createdAtIso: [...stringBad, null],
    updatedAtIso: [...stringBad, null],
    priorAttemptId: stringBad,
    sessionId: stringBad,
    briefDigest: stringBad,
    briefPackagePath: stringBad,
    fixNumber: countBad,
    dispatchRevision: countBad,
    completionReceipt: objectBad,
    artifacts: objectBad,
    usage: objectBad,
    runner: objectBad,
  };

  const statusOf = (raw: unknown): string => parseVersionedAttemptStateRecord(raw).status;

  it('refuses a stored attempt for each field of a wrong type', async () => {
    expect(statusOf(complete)).toBe('ok');
    const withoutResumedFromHead = { ...complete };
    delete withoutResumedFromHead.resumedFromHead;
    expect(statusOf(withoutResumedFromHead), 'resumedFromHead: absent').toBe('invalid');
    for (const key of nullable) {
      expect(statusOf({ ...complete, [key]: null }), `${key}: null`).toBe('ok');
    }
    // Without a head and with a prior attempt, only the rule on `kind` itself can refuse a wrong kind.
    const headless = { ...withoutResumedFromHead, priorAttemptId: 'att-0' };
    expect(statusOf(headless), 'prior attempt, no head').toBe('ok');
    for (const [key, values] of Object.entries(wrong)) {
      const base = key === 'kind' ? headless : complete;
      for (const value of values) {
        expect(statusOf({ ...base, [key]: value }), `${key}: ${JSON.stringify(value)}`).toBe('invalid');
      }
    }
    expect(statusOf(null)).toBe('invalid');

    const file = path.join(tempDir, 'attempts.json');
    await fs.writeFile(file, JSON.stringify([complete, { ...complete, id: 'att-2', state: 'finished' }]), 'utf8');
    await expect(new AttemptRepositoryAdapter({ stateDir: tempDir }).listAllAttempts()).rejects.toBeInstanceOf(
      StateFileUnreadableError,
    );
  });

  it('keeps a stored attempt that lacks optional fields and one with an unknown field', async () => {
    const short = { id: 'att-short', workOrderId: 'wo-1' };
    const newer = { ...complete, addedLater: { nested: [1] }, revision: 1.5 };
    await fs.writeFile(path.join(tempDir, 'attempts.json'), JSON.stringify([short, newer]), 'utf8');
    const adapter = new AttemptRepositoryAdapter({ stateDir: tempDir });

    expect(await adapter.findAttemptById('att-short')).toEqual({ ...short, schemaVersion: 1, revision: 0 });
    expect(await adapter.findAttemptById('att-1')).toEqual({ ...newer, schemaVersion: 1, revision: 0 });
  });

  it('refuses a stored attempt with a reserved key', () => {
    for (const key of ['__proto__', 'constructor', 'prototype']) {
      const text = `{"${key}":null,${JSON.stringify(complete).slice(1)}`;
      expect(statusOf(JSON.parse(text)), key).toBe('invalid');
    }
  });
});
