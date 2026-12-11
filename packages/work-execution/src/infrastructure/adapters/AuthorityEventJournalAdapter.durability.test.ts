import { promises as fs } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { StopAuthorityEvent } from '../../domain/authority-event-mapping.js';
import { AuthorityEventJournalAdapter } from './AuthorityEventJournalAdapter.adapter.js';

function stopEvent(eventId: string): StopAuthorityEvent {
  return {
    eventId,
    kind: 'stop',
    actor: 'op.cli',
    organizationId: null,
    atIso: '2026-11-26T08:30:00Z',
    beforeRevision: null,
    afterRevision: null,
  };
}

describe('AuthorityEventJournalAdapter durability', () => {
  let stateDir: string;
  let filePath: string;

  beforeEach(async () => {
    stateDir = await fs.mkdtemp(path.join(os.tmpdir(), 'fleet-authority-durability-'));
    filePath = path.join(stateDir, 'authority-events.jsonl');
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await fs.rm(stateDir, { recursive: true, force: true });
  });

  it('record prepends a newline when the live journal has a torn tail without trailing newline', async () => {
    const torn = '{"eventId":"torn';
    await fs.writeFile(filePath, torn, 'utf8');
    const journal = new AuthorityEventJournalAdapter({ stateDir });
    const event = stopEvent('stop:fresh');

    await expect(journal.record(event)).resolves.toEqual({ outcome: 'recorded' });
    await expect(journal.record(event)).resolves.toEqual({ outcome: 'recorded' });

    expect(await fs.readFile(filePath, 'utf8')).toBe(`${torn}\n${JSON.stringify(event)}\n`);
  });

  it('record syncs the appended file handle before returning recorded', async () => {
    const realOpen = fs.open.bind(fs);
    let syncs = 0;
    let failSync = false;
    vi.spyOn(fs, 'open').mockImplementation(async (target, flags, mode) => {
      const handle = await realOpen(target, flags, mode);
      if (String(target) === filePath && flags === 'a') {
        const realSync = handle.sync.bind(handle);
        vi.spyOn(handle, 'sync').mockImplementation(async () => {
          syncs += 1;
          if (failSync) {
            throw new Error('sync failed');
          }
          await realSync();
        });
      }
      return handle;
    });
    const journal = new AuthorityEventJournalAdapter({ stateDir });

    await expect(journal.record(stopEvent('stop:one'))).resolves.toEqual({ outcome: 'recorded' });
    expect(syncs).toBe(1);
    await expect(journal.record(stopEvent('stop:two'))).resolves.toEqual({ outcome: 'recorded' });
    expect(syncs).toBe(2);

    failSync = true;
    await expect(journal.record(stopEvent('stop:three'))).resolves.toEqual({
      outcome: 'refused',
      reason: 'unavailable',
    });
  });
});
