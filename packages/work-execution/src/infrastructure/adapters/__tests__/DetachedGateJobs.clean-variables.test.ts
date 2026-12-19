// A single detached job starts from a clean set of variables: every name the scripts assign is unset first, and the
// names are kept in one list.

import { randomBytes } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import type { CommandExecutorPort } from '../../../application/ports/out/CommandExecutorPort.out-port.js';
import * as detachedModule from '../DetachedGateJobs.helper.js';
import { DetachedGateJobs, POLL_SCRIPT } from '../DetachedGateJobs.helper.js';
import * as sequenceModule from '../GateSequence.helper.js';
import { CLEANED_NAMES } from '../GateSequence.helper.js';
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

  it('lists every name the scripts assign', () => {
    const scripts = Object.entries({ ...detachedModule, ...sequenceModule })
      .filter(([name, value]) => name.endsWith('_SCRIPT') && typeof value === 'string')
      .map(([name, value]) => [name, value as string] as const);
    expect(scripts.length).toBeGreaterThanOrEqual(7);
    const assigned = new Set<string>();
    for (const [name, script] of scripts) {
      // Every exported script starts with the shared line.
      expect(script.startsWith(`unset ${CLEANED_NAMES.join(' ')}\nset +a\n`), name).toBe(true);
      for (const line of script.split('\n')) {
        if (line.trimStart().startsWith('#') || line.startsWith('unset ')) {
          continue;
        }
        for (const match of line.matchAll(/(?:^|[\s;&|({"'])([A-Za-z_][A-Za-z0-9_]*)=(?!=)/g)) {
          assigned.add(match[1] ?? '');
        }
        for (const match of line.matchAll(/\bread\s+(?:-r\s+)?((?:[A-Za-z_]\w*[ \t]*)+)/g)) {
          for (const variable of (match[1] ?? '').trim().split(/\s+/)) {
            assigned.add(variable);
          }
        }
        for (const match of line.matchAll(/\bfor\s+(\w+)\s+in\b/g)) {
          assigned.add(match[1] ?? '');
        }
      }
    }
    // IFS and the throwaway name `_` are not read from the environment by the shell.
    assigned.delete('IFS');
    assigned.delete('_');
    expect([...assigned].filter((name) => !CLEANED_NAMES.includes(name)).sort()).toEqual([]);
  });

  it('starts from a clean set of variables', async () => {
    const placeholder = 'PLACEHOLDER-' + randomBytes(16).toString('hex');
    const inherited: Record<string, string> = { PATH: process.env['PATH'] ?? '/usr/bin:/bin' };
    for (const name of CLEANED_NAMES) {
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
    for (const name of CLEANED_NAMES) {
      expect(text.split('\n').some((line) => line.startsWith(`${name}=`)), name).toBe(false);
    }
  }, 30_000);

  const wrapperText = (): string => {
    const match = /wrapper='([\s\S]*?)'\nif \[ "\$mode" = start \]/.exec(POLL_SCRIPT);
    return match?.[1] ?? '';
  };

  // Runs the wrapper text on its own, as the start script does, with the given environment.
  const runWrapper = (shell: string, env: Record<string, string>, key: string): string => {
    const dir = join(base, 'wrapper-job');
    mkdirSync(dir, { recursive: true });
    const seen = join(base, 'wrapper-env');
    execFileSync(
      shell,
      ['-c', wrapperText(), 'fleet-gate-job', dir, '30', String(Math.floor(Date.now() / 1000) + 30), REF, ptrace, 'print(1)', '/usr/bin/python3', '/usr/bin/timeout', 'sh', '-c', `tr '\\000' '\\n' < /proc/$$/environ > "${seen}"`],
      { env, input: `${key}\n`, timeout: 20_000 },
    );
    return readFileSync(seen, 'utf8');
  };

  it('starts the wrapper from a clean set of variables', () => {
    const key = randomBytes(32).toString('hex');
    const env: Record<string, string> = { PATH: process.env['PATH'] ?? '/usr/bin:/bin' };
    for (const name of CLEANED_NAMES) {
      env[name] = 'x';
    }
    const text = runWrapper('sh', env, key);
    expect(text.length).toBeGreaterThan(10);
    expect(text.includes(key)).toBe(false);
    for (const name of CLEANED_NAMES) {
      expect(text.split('\n').some((line) => line.startsWith(`${name}=`)), name).toBe(false);
    }
  });

  it('switches the shell export-all option off in both scripts', () => {
    const key = randomBytes(32).toString('hex');
    const text = runWrapper('bash', { PATH: process.env['PATH'] ?? '/usr/bin:/bin', SHELLOPTS: 'allexport' }, key);
    expect(text.length).toBeGreaterThan(10);
    expect(text.includes(key)).toBe(false);
    expect(wrapperText().includes('set +a\n')).toBe(true);
    expect(POLL_SCRIPT.startsWith(`unset ${CLEANED_NAMES.join(' ')}\nset +a\n`)).toBe(true);
  });
});
