import { promises as fs } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import type { AttemptRecord } from '../../../domain/execution-records.js';
import {
  AttemptRepositoryAdapter,
  parseAttemptStateRecord,
} from '../AttemptRepositoryAdapter.adapter.js';
import { StateFileUnreadableError } from '../file-store.js';

const legacyFixture = path.join(import.meta.dirname, 'compat-fixtures', 'attempts.legacy.json');

function good(overrides: Record<string, unknown> = {}): Record<string, unknown> {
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

describe('stored attempt record shape', () => {
  let tempDir: string;
  beforeEach(async () => {
    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'fleet-attempt-shape-'));
  });
  afterEach(async () => {
    await fs.rm(tempDir, { recursive: true, force: true }).catch(() => {});
  });

  const attemptsPath = () => path.join(tempDir, 'attempts.json');
  const quarantineDir = () => path.join(tempDir, 'quarantine');

  async function expectRefused(text: string): Promise<void> {
    await fs.rm(quarantineDir(), { recursive: true, force: true });
    await fs.writeFile(attemptsPath(), text, 'utf8');
    const adapter = new AttemptRepositoryAdapter({ stateDir: tempDir });
    await expect(adapter.listAllAttempts()).rejects.toBeInstanceOf(StateFileUnreadableError);
    expect(await fs.readdir(quarantineDir())).toHaveLength(1);
  }
  const listWith = (bad: Record<string, unknown>) => JSON.stringify([good(), { ...good({ id: 'b' }), ...bad }]);

  it('refuses a stored attempt whose kind is not initial or fix', async () => {
    await expectRefused(listWith({ kind: 'other' }));
  });

  it('refuses a stored attempt with an unknown state or outcome', async () => {
    await expectRefused(listWith({ state: 'bogus' }));
    await expectRefused(listWith({ outcome: 'bogus' }));
  });

  it('refuses a stored attempt whose fixNumber is not a whole number from 0', async () => {
    for (const fixNumber of [-1, 1.5, '1']) {
      await expectRefused(listWith({ fixNumber }));
    }
  });

  it('refuses a stored attempt with a non-string worktreePath, baseCommit or timestamps', async () => {
    for (const field of ['worktreePath', 'baseCommit', 'createdAtIso', 'updatedAtIso']) {
      await expectRefused(listWith({ [field]: 5 }));
    }
  });

  it('refuses a stored attempt whose optional string fields or revision have the wrong type', async () => {
    await expectRefused(listWith({ priorAttemptId: 3 }));
    await expectRefused(listWith({ sessionId: 3 }));
    await expectRefused(listWith({ dispatchRevision: -1 }));
    await expectRefused(listWith({ dispatchRevision: 1.5 }));
  });

  it('refuses a stored attempt carrying a reserved key', async () => {
    const text = JSON.stringify([good()]).replace('"id":"att-1"', '"__proto__":{"x":1},"id":"att-1"');
    expect(Object.hasOwn(JSON.parse(text)[0], '__proto__')).toBe(true);
    await expectRefused(text);
  });

  it('keeps a legacy record and a record with an unknown stop reason', async () => {
    const legacy = await fs.readFile(legacyFixture, 'utf8');
    await fs.writeFile(attemptsPath(), legacy, 'utf8');
    const read = await new AttemptRepositoryAdapter({ stateDir: tempDir }).listAllAttempts();
    expect(read).toHaveLength(1);
    expect(read[0]?.id).toBe('attempt-example-1');

    await fs.writeFile(attemptsPath(), JSON.stringify([good({ stopReason: 'a-newer-reason', dispatchRevision: 2 })]), 'utf8');
    const kept = await new AttemptRepositoryAdapter({ stateDir: tempDir }).listAllAttempts();
    expect((kept[0] as unknown as Record<string, unknown>).stopReason).toBe('a-newer-reason');
  });

  it('answers the same refusal through the state check parser', () => {
    const versioned = (o: Record<string, unknown>) => ({ ...good(), schemaVersion: 1, ...o });
    expect(parseAttemptStateRecord(versioned({}))).toBeDefined();
    for (const bad of [
      { kind: 'other' },
      { state: 'bogus' },
      { outcome: 'bogus' },
      { fixNumber: -1 },
      { worktreePath: 5 },
      { updatedAtIso: 5 },
    ]) {
      expect(parseAttemptStateRecord(versioned(bad))).toBeUndefined();
    }
    const record: AttemptRecord | undefined = parseAttemptStateRecord(versioned({ stopReason: 'x' }));
    expect(record).toBeDefined();
  });
});
