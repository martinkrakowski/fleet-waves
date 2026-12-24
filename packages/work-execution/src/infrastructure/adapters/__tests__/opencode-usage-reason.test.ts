import { describe, expect, it } from 'vitest';

import type { AttemptRecord } from '../../../domain/execution-records.js';
import { OpencodeApiUsageAdapter } from '../OpencodeApiUsageAdapter.adapter.js';

async function reasonOf(stderr: string): Promise<string | null | undefined> {
  const adapter = new OpencodeApiUsageAdapter({
    routeForAttempt: () => ({ ok: true, remotePort: 4166, sshHost: null, authFile: null, transport: 'local' }),
    run: async () => ({ exitCode: 3, stdout: '', stderr }),
  });
  const result = await adapter.readUsage({ attempt: { id: 'attempt-1', sessionId: 'ses_test_123' } as AttemptRecord });
  return result.outcome === 'unavailable' ? result.usage.reason : undefined;
}

describe('reason of a failed usage read', () => {
  it('a long line is cut', async () => {
    const line = 'word '.repeat(100);
    expect(await reasonOf(`${line}\n`)).toBe(`exit 3: ${line.slice(0, 200)}`);
  });

  it('a line with a known shape is left out', async () => {
    // Built from parts so that this file holds no such literal.
    const values = [
      `gh${'p_'}${'A'.repeat(30)}`,
      `xo${'xs-'}${'1'.repeat(12)}`,
      `pass${'word'}="${'q'.repeat(8)}"`,
    ];
    for (const value of values) {
      expect(await reasonOf(`request failed: ${value}\n`)).toBe('exit 3');
      // The value starts before the cut and ends after it.
      expect(await reasonOf(`${'word '.repeat(38)}${value}\n`)).toBe('exit 3');
    }
  });

  it('control characters become spaces', async () => {
    expect(await reasonOf('first\tsecond\u0000third\u001bfourth\u007f.\n')).toBe('exit 3: first second third fourth .');
  });
});
