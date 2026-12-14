/**
 * The `shellTestRunner` gate opt-in is read only from the operator-set runner capability, and only as boolean true.
 */

import { describe, expect, it } from 'vitest';

import { ProjectProfileReadAdapter } from '../ProjectProfileReadAdapter.adapter.js';

const base = {
  projectId: 'proj-1',
  status: 'active',
  repository: 'git@example.org:acme/app.git',
  clones: {},
  gateProcedures: [],
  revision: 1,
};

async function read(extra: Record<string, unknown>): Promise<Record<string, unknown> | null> {
  const adapter = new ProjectProfileReadAdapter({
    inspect: async () => ({ outcome: 'found', profile: { ...base, ...extra } }),
  });
  return (await adapter.readProjectProfile('proj-1')) as Record<string, unknown> | null;
}

describe('ProjectProfileReadAdapter shellTestRunner', () => {
  it('is true only for the boolean capability true', async () => {
    expect((await read({ runnerCapabilities: { shellTestRunner: true } }))?.shellTestRunner).toBe(true);
    for (const value of [false, 'true', 1, 'yes', null, undefined]) {
      expect(await read({ runnerCapabilities: { shellTestRunner: value } })).not.toHaveProperty('shellTestRunner');
    }
    expect(await read({})).not.toHaveProperty('shellTestRunner');
    expect(await read({ runnerCapabilities: 'x' })).not.toHaveProperty('shellTestRunner');
    expect(await read({ runnerCapabilities: { other: true } })).not.toHaveProperty('shellTestRunner');
  });
});
