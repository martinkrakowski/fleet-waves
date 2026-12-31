import { createHash } from 'node:crypto';
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import type { RelayNoticeRequest } from '../application/ports/out/RelayTransportPort.out-port.js';
import type { ObservationEnvelopeProps } from '../domain/value-objects/ObservationEnvelope.vo.js';
import { ObservationPublicationAdapter } from '../infrastructure/adapters/ObservationPublicationAdapter.adapter.js';
import { RelayTransportAdapter } from '../infrastructure/adapters/RelayTransportAdapter.adapter.js';

function notice(requestId: string, summary = 'summary'): RelayNoticeRequest {
  return { requestId, projectId: 'project-1', recipientId: 'recipient-1', summary };
}

function observation(observationId: string, payloadSummary = 'summary'): ObservationEnvelopeProps {
  return {
    observationId,
    projectId: 'project-1',
    eventKind: 'attempt-finished',
    sourceAttemptId: null,
    payloadSummary,
    recordedAtIso: '2026-01-01T00:00:00.000Z',
  };
}

function digestName(prefix: string, id: string): string {
  return `${prefix}~${createHash('sha256').update(id, 'utf8').digest('hex').slice(0, 16)}.json`;
}

function withThrowingGetter<T extends object>(value: T, field: keyof T): T {
  return Object.defineProperty({ ...value }, field, {
    enumerable: true,
    get(): never {
      throw new Error('unreadable field');
    },
  });
}

describe('outbox write safety', () => {
  let root: string;
  let outboxDir: string;

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'outbox-safety-'));
    outboxDir = join(root, 'outbox');
  });

  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  async function written(field: string): Promise<string[]> {
    const names = await readdir(outboxDir);
    const values = await Promise.all(
      names.map(async (name) => {
        const parsed = JSON.parse(await readFile(join(outboxDir, name), 'utf8')) as Record<
          string,
          string
        >;
        return `${parsed[field]}`;
      }),
    );
    return values.sort();
  }

  it('distinct outbox files for a/b and a-b in RelayTransportAdapter', async () => {
    const adapter = new RelayTransportAdapter({ outboxDir });
    await adapter.deliverRelayNotice(notice('a/b', 'slash'));
    await adapter.deliverRelayNotice(notice('a-b', 'dash'));
    expect(await written('summary')).toEqual(['dash', 'slash']);
  });

  it('distinct outbox files for a/b and a-b in ObservationPublicationAdapter', async () => {
    const adapter = new ObservationPublicationAdapter({ outboxDir });
    await adapter.publishObservationSnapshot(observation('a/b', 'slash'));
    await adapter.publishObservationSnapshot(observation('a-b', 'dash'));
    expect(await written('payloadSummary')).toEqual(['dash', 'slash']);
  });

  it('dot and dot-dot notice ids get the ~<digest16>.json digest form inside outboxDir', async () => {
    const relay = new RelayTransportAdapter({ outboxDir });
    for (const id of ['.', '..']) {
      await relay.deliverRelayNotice(notice(id));
    }
    expect((await readdir(outboxDir)).sort()).toEqual([digestName('.', '.'), digestName('..', '..')].sort());
  });

  it('dot and dot-dot observation ids return delivery-gap and write nothing', async () => {
    const observations = new ObservationPublicationAdapter({ outboxDir });
    for (const id of ['.', '..']) {
      expect((await observations.publishObservationSnapshot(observation(id))).outcome).toBe('delivery-gap');
    }
    expect(await readdir(root)).toEqual([]);
  });

  it('an over-long safe id is shortened to a prefix and digest', async () => {
    const id = 'a'.repeat(300);
    const result = await new RelayTransportAdapter({ outboxDir }).deliverRelayNotice(notice(id));
    expect(result.outcome).toBe('delivered');
    expect(await readdir(outboxDir)).toEqual([digestName('a'.repeat(64), id)]);
  });

  it('safe ids keep their own file name and leave no temp files', async () => {
    await new RelayTransportAdapter({ outboxDir }).deliverRelayNotice(notice('req-1'));
    await new ObservationPublicationAdapter({ outboxDir }).publishObservationSnapshot(
      observation('obs-1'),
    );
    expect((await readdir(outboxDir)).sort()).toEqual(['obs-1.json', 'req-1.json']);
  });

  it('unwritable outboxDir returns delivery-gap without leaving temp files', async () => {
    await writeFile(outboxDir, 'a file, not a directory', 'utf8');
    const relayed = await new RelayTransportAdapter({ outboxDir }).deliverRelayNotice(
      notice('req-1'),
    );
    const observed = await new ObservationPublicationAdapter({
      outboxDir,
    }).publishObservationSnapshot(observation('obs-1'));
    expect(relayed.outcome).toBe('delivery-gap');
    expect(observed.outcome).toBe('delivery-gap');
    expect(await readdir(root)).toEqual(['outbox']);
  });

  it('null or throwing-getter relay request returns delivery-gap', async () => {
    const adapter = new RelayTransportAdapter({ outboxDir });
    for (const request of [
      null as unknown as RelayNoticeRequest,
      notice(''),
      withThrowingGetter(notice('req-1'), 'summary'),
    ]) {
      await expect(adapter.deliverRelayNotice(request)).resolves.toMatchObject({
        outcome: 'delivery-gap',
      });
    }
    await expect(readdir(outboxDir)).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('invalid or throwing-getter observation envelope returns delivery-gap', async () => {
    const adapter = new ObservationPublicationAdapter({ outboxDir });
    for (const envelope of [
      null as unknown as ObservationEnvelopeProps,
      observation(''),
      withThrowingGetter(observation('obs-1'), 'payloadSummary'),
    ]) {
      await expect(adapter.publishObservationSnapshot(envelope)).resolves.toMatchObject({
        outcome: 'delivery-gap',
      });
    }
    await expect(readdir(outboxDir)).rejects.toMatchObject({ code: 'ENOENT' });
  });
});
