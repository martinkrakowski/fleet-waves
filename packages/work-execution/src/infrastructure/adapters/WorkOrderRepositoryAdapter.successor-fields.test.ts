import { promises as fs } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { parseWorkOrderStateRecord, WorkOrderRepositoryAdapter } from './WorkOrderRepositoryAdapter.adapter.js';

const RECORD: Readonly<Record<string, unknown>> = {
  id: 'wo-1',
  projectId: 'proj-1',
  taskId: 'task-1',
  laneId: 'lane-1',
  planRef: { projectId: 'proj-1', planId: 'plan-1', laneId: 'lane-1' },
  supersedesWorkOrderId: 'wo-0',
  prerequisiteWorkOrderIds: ['wo-pre'],
  revision: 1,
  createdAtIso: '2026-12-15T10:00:00.000Z',
  updatedAtIso: '2026-12-15T10:00:00.000Z',
};

const MALFORMED: readonly Readonly<Record<string, unknown>>[] = [
  { projectId: 7 },
  { projectId: null },
  { taskId: 7 },
  { laneId: null },
  { planRef: null },
  { planRef: 'plan-1' },
  { planRef: { projectId: 'proj-1', planId: 'plan-1' } },
  { supersedesWorkOrderId: ['wo-0'] },
  { prerequisiteWorkOrderIds: 5 },
  { prerequisiteWorkOrderIds: 'wo-pre' },
  { prerequisiteWorkOrderIds: ['wo-pre', null] },
  { createdAtIso: 1 },
  { updatedAtIso: null },
];

describe('WorkOrderRepositoryAdapter successor fields', () => {
  let stateDir: string;

  beforeEach(async () => {
    stateDir = await fs.mkdtemp(path.join(os.tmpdir(), 'fleet-work-order-successor-fields-'));
  });

  afterEach(async () => {
    await fs.rm(stateDir, { recursive: true, force: true });
  });

  it('refuses a stored record whose successor fields have the wrong type', async () => {
    for (const change of MALFORMED) {
      const text = JSON.stringify([{ ...RECORD, ...change }]);
      await fs.writeFile(path.join(stateDir, 'work-orders.json'), text, 'utf8');

      const reader = new WorkOrderRepositoryAdapter({ stateDir, readOnly: true });
      await expect(reader.listWorkOrdersByProject(), JSON.stringify(change)).rejects.toThrow(/failed validation/);
    }
  });

  it('accepts well typed successor fields, an unparseable time, and a record without them', () => {
    const unparseable = { ...RECORD, updatedAtIso: 'not-a-date' };
    const bare = { id: 'wo-old', revision: 0 };

    for (const record of [RECORD, unparseable, bare]) {
      expect(parseWorkOrderStateRecord(record)).toBe(record);
    }
  });
});
