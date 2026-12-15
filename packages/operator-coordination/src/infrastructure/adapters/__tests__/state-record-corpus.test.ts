import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it, vi } from 'vitest';

import { parseVersionedOrchestratorRequestStateRecord } from '../OrchestratorRequestRepositoryAdapter.adapter.js';
import { inspectRecordListBytes, inspectVersionedRecordListBytes } from '../file-store.js';

const fixtureBytes = readFileSync(
  fileURLToPath(new URL('../__fixtures__/state-record-corpus.json', import.meta.url)),
);
const requests = JSON.parse(fixtureBytes.toString('utf8')) as Record<string, unknown>[];

const withoutSchemaVersion = (record: Record<string, unknown>): Record<string, unknown> =>
  Object.fromEntries(Object.entries(record).filter(([key]) => key !== 'schemaVersion'));

describe('operator-coordination stored-record compatibility corpus', () => {
  it('reads every orchestrator-requests.json fixture through the current reader', () => {
    expect(parseVersionedOrchestratorRequestStateRecord(requests[0])).toEqual({
      status: 'ok',
      schemaVersion: 1,
      record: withoutSchemaVersion(requests[0]!),
    });
    expect(parseVersionedOrchestratorRequestStateRecord(requests[1])).toEqual({
      status: 'ok',
      schemaVersion: 1,
      record: withoutSchemaVersion(requests[1]!),
    });
  });

  it('inspects the whole fixture list as schemaVersion 1 records', () => {
    expect(inspectVersionedRecordListBytes(fixtureBytes, parseVersionedOrchestratorRequestStateRecord)).toEqual({
      status: 'ok',
      records: requests.map(withoutSchemaVersion),
      schemaVersions: [1],
    });
  });

  it('refuses unknown future schemaVersion for orchestrator-requests', () => {
    expect(parseVersionedOrchestratorRequestStateRecord({ ...requests[1], schemaVersion: 99 })).toEqual({
      status: 'unknown-version',
    });
    expect(
      inspectVersionedRecordListBytes(
        Buffer.from(JSON.stringify([requests[0], { ...requests[1], schemaVersion: 99 }]), 'utf8'),
        parseVersionedOrchestratorRequestStateRecord,
      ),
    ).toEqual({
      status: 'unknown-version',
      detail: expect.stringMatching(/^record 1 has an unsupported schemaVersion \(.+\)$/),
      recordIndex: 1,
    });
  });

  it('refuses invalid JSON bytes', () => {
    const invalid = Buffer.from('[{"requestId":', 'utf8');
    expect(inspectRecordListBytes(invalid, parseVersionedOrchestratorRequestStateRecord)).toEqual({
      status: 'unreadable',
      detail: 'not valid JSON',
      recordIndex: null,
    });
    expect(inspectVersionedRecordListBytes(invalid, parseVersionedOrchestratorRequestStateRecord)).toEqual({
      status: 'unreadable',
      detail: 'not valid JSON',
      recordIndex: null,
    });
  });

  it('refuses non-array JSON root', () => {
    for (const root of ['{}', '"text"', '42', 'null', 'true']) {
      expect(
        inspectVersionedRecordListBytes(Buffer.from(root, 'utf8'), parseVersionedOrchestratorRequestStateRecord),
      ).toEqual({
        status: 'unreadable',
        detail: 'expects a record list',
        recordIndex: null,
      });
    }
  });

  it('refuses null record element', () => {
    expect(parseVersionedOrchestratorRequestStateRecord(null)).toEqual({ status: 'invalid' });
    expect(
      inspectVersionedRecordListBytes(
        Buffer.from(JSON.stringify([requests[0], null]), 'utf8'),
        parseVersionedOrchestratorRequestStateRecord,
      ),
    ).toEqual({
      status: 'unreadable',
      detail: 'record 1 failed validation',
      recordIndex: 1,
    });
  });

  it('refuses malformed orchestrator request record', () => {
    expect(parseVersionedOrchestratorRequestStateRecord({ ...requests[0], kind: 'undeclared-kind' })).toEqual({
      status: 'invalid',
    });
    expect(parseVersionedOrchestratorRequestStateRecord({ ...requests[0], requestId: 'not-a-ulid' })).toEqual({
      status: 'invalid',
    });
    expect(
      inspectVersionedRecordListBytes(
        Buffer.from(JSON.stringify([{ ...requests[0], state: 'undeclared-state' }]), 'utf8'),
        parseVersionedOrchestratorRequestStateRecord,
      ),
    ).toEqual({
      status: 'unreadable',
      detail: 'record 0 failed validation',
      recordIndex: 0,
    });
  });

  it('refuses throwing getter and accessor schemaVersion without invoking them', () => {
    const getter = vi.fn(() => {
      throw new Error('getter must not run');
    });
    const hostileVersion = { ...requests[0] };
    Object.defineProperty(hostileVersion, 'schemaVersion', { enumerable: true, configurable: true, get: getter });
    expect(parseVersionedOrchestratorRequestStateRecord(hostileVersion)).toEqual({ status: 'invalid' });
    expect(getter).not.toHaveBeenCalled();

    const hostileField = { ...requests[0] };
    Object.defineProperty(hostileField, 'projectId', { enumerable: true, configurable: true, get: getter });
    expect(parseVersionedOrchestratorRequestStateRecord(hostileField)).toEqual({ status: 'invalid' });
    expect(getter).not.toHaveBeenCalled();
  });
});
