// A single detached job starts from a clean set of variables: a variable of the caller's environment that carries one
// of the script's own names is unset first, so it never reaches the job's command, and the names are kept in one list.

import { randomBytes } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import type { CommandExecutorPort } from '../../../application/ports/out/CommandExecutorPort.out-port.js';
import { DetachedGateJobs, POLL_SCRIPT, SINGLE_JOB_CLEANED_NAMES } from '../DetachedGateJobs.helper.js';
import { LocalExecutor } from '../LocalExecutor.adapter.js';

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
const REF = 'b'.repeat(24) + '-c0';

describe('DetachedGateJobs clean variables', () => {
  let base: string;
  let root: string;
  let ptrace: string;

  beforeEach(() => {
    base = mkdtempSync(join(tmpdir(), 'gate-clean-'));
    root = join(base, 'state');
    ptrace = join(base, 'ptrace_scope');
    writeFileSync(ptrace, '1\n');
  });
  afterEach(() => {
    rmSync(base, { recursive: true, force: true });
  });

  it('lists every variable name the script assigns in the clean set, so a new one cannot be forgotten', () => {
    const assigned = new Set<string>();
    for (const line of POLL_SCRIPT.split('\n')) {
      if (line.trimStart().startsWith('#') || line.startsWith('unset ')) {
        continue;
      }
      for (const match of line.matchAll(/(?:^|[\s;&|({"'])([A-Za-z_][A-Za-z0-9_]*)=(?!=)/g)) {
        assigned.add(match[1] ?? '');
      }
      for (const match of line.matchAll(/\bread\s+(?:-r\s+)?((?:[A-Za-z_]\w*[ \t]*)+)/g)) {
        for (const name of (match[1] ?? '').trim().split(/\s+/)) {
          assigned.add(name);
        }
      }
      for (const match of line.matchAll(/\bfor\s+(\w+)\s+in\b/g)) {
        assigned.add(match[1] ?? '');
      }
    }
    assigned.delete('IFS');
    expect([...assigned].filter((name) => !SINGLE_JOB_CLEANED_NAMES.includes(name)).sort()).toEqual([]);
    expect(POLL_SCRIPT.startsWith(`unset ${SINGLE_JOB_CLEANED_NAMES.join(' ')}\n`)).toBe(true);
  });

  it('starts from a clean set of variables: an inherited variable of the script names never reaches the command', async () => {
    const placeholder = 'PLACEHOLDER-' + randomBytes(16).toString('hex');
    const inherited: Record<string, string> = { PATH: process.env['PATH'] ?? '/usr/bin:/bin' };
    for (const name of SINGLE_JOB_CLEANED_NAMES) {
      inherited[name] = placeholder;
    }
    const inner = new LocalExecutor();
    const exporting = new DetachedGateJobs(
      { run: (argv: readonly string[], options?: object) => inner.run(argv, { ...options, env: inherited }) } as unknown as CommandExecutorPort,
      { root, ptraceScopeFile: ptrace },
    );
    const seen = join(base, 'env');
    const key = randomBytes(32).toString('hex');
    await exporting.poll({
      jobRef: REF,
      mode: 'start',
      key,
      timeoutMs: 60_000,
      argv: ['sh', '-c', `tr '\\000' '\\n' < /proc/$$/environ > "${seen}"`],
      maxOutputBytes: 1_000_000,
    });
    let text = '';
    for (let i = 0; i < 50 && text.length === 0; i += 1) {
      await sleep(100);
      try {
        text = readFileSync(seen, 'utf8');
      } catch {
        // not written yet
      }
    }
    expect(text.length).toBeGreaterThan(10);
    expect(text.includes(placeholder)).toBe(false);
    expect(text.includes(key)).toBe(false);
    for (const name of SINGLE_JOB_CLEANED_NAMES) {
      expect(text.split('\n').some((line) => line.startsWith(`${name}=`)), name).toBe(false);
    }
  }, 30_000);
});
