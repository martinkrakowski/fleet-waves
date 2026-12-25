import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AttemptRecord, LaneSessionEventPort, ReadLaneSessionEventsResult } from '@fleet/work-execution';

import { createConfiguredWorkComposition, type WorkCompositionOptions } from '../work/composition.js';
import { composeSessionEvents } from './session-events.js';

function attempt(overrides: Record<string, unknown> = {}): AttemptRecord {
  return { id: 'attempt-1', ...overrides } as unknown as AttemptRecord;
}

function runner(kind: unknown, overrides: Record<string, unknown> = {}) {
  return { kind, remotePort: null, host: null, agent: null, model: 'model-a', variant: null, ...overrides };
}

function answering(cursor: string) {
  const readEvents = vi.fn(async (): Promise<ReadLaneSessionEventsResult> => ({ outcome: 'read', events: [], cursor }));
  return { readEvents };
}

describe('composeSessionEvents', () => {
  it('reads through the adapter of the recorded runner kind', async () => {
    const opencode = answering('runner:1');
    const agy = answering('runner:2');
    const port = composeSessionEvents({ opencode, agy });
    const request = { attempt: attempt({ runner: runner('agy') }), after: 'runner:1' };

    await expect(port.readEvents(request)).resolves.toMatchObject({ cursor: 'runner:2' });
    expect(agy.readEvents).toHaveBeenCalledWith(request);
    expect(opencode.readEvents).not.toHaveBeenCalled();
    await expect(port.readEvents({ attempt: attempt({ runner: runner('opencode') }) })).resolves.toMatchObject({
      cursor: 'runner:1',
    });
    expect(agy.readEvents).toHaveBeenCalledTimes(1);
  });

  it('calls no adapter for an unknown runner kind', async () => {
    const opencode = answering('runner:1');
    const agy = answering('runner:2');
    const port = composeSessionEvents({ opencode, agy });

    for (const recorded of [runner('other'), runner(undefined), null, undefined]) {
      await expect(port.readEvents({ attempt: attempt({ runner: recorded }) })).resolves.toEqual({
        outcome: 'unavailable',
        reason: 'unsupported runner kind',
        events: [],
        cursor: null,
      });
    }
    expect(opencode.readEvents).not.toHaveBeenCalled();
    expect(agy.readEvents).not.toHaveBeenCalled();
  });

  it('turns a rejecting adapter into unavailable', async () => {
    const rejecting: LaneSessionEventPort = {
      readEvents: async () => {
        throw new Error('detail-from-the-adapter');
      },
    };
    const port = composeSessionEvents({ opencode: rejecting, agy: rejecting });

    for (const kind of ['opencode', 'agy']) {
      const result = await port.readEvents({ attempt: attempt({ runner: runner(kind) }) });
      expect(result).toEqual({ outcome: 'unavailable', reason: 'session source failed', events: [], cursor: null });
    }
  });
});

describe('the configured composition session events', () => {
  let root: string;
  let worktree: string;
  let ocmRunBin: string;

  beforeEach(() => {
    root = realpathSync(mkdtempSync(join(tmpdir(), 'session-events-')));
    worktree = join(root, 'worktree');
    mkdirSync(worktree);
    ocmRunBin = join(root, 'ocm-run');
    const lines = [{ data: {} }, { data: [{ parts: [{ type: 'text', text: 'a session line' }] }] }];
    writeFileSync(ocmRunBin, `#!/bin/sh\ncat <<'END'\n${lines.map((line) => JSON.stringify(line)).join('\n')}\nEND\n`, {
      mode: 0o755,
    });
    const hash = execFileSync('sh', ['-c', 'printf %s "$1" | sha256sum', 'sh', worktree]).toString().split(' ')[0] ?? '';
    const runDir = join(root, '.local', 'state', 'agy-run', 'runs', hash);
    mkdirSync(runDir, { recursive: true });
    writeFileSync(join(runDir, 'out'), JSON.stringify({ response: 'finished the work' }));
    writeFileSync(join(runDir, 'err'), '');
    writeFileSync(join(runDir, 'last'), 'end=2026-12-22T10:00:05Z exit=0 secs=5 tokens=42 denied=0 model=model-a mode=full before=none\n');
    vi.stubEnv('HOME', root);
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    rmSync(root, { recursive: true, force: true });
  });

  function composed(content?: 'full'): LaneSessionEventPort {
    const installation = {
      schemaVersion: 2,
      ...(content === undefined ? {} : { policy: { liveTail: { content } } }),
    } as WorkCompositionOptions['installation'];
    const { laneSessionEvents } = createConfiguredWorkComposition({ installation, ocmRunBin });
    if (laneSessionEvents === undefined) {
      throw new Error('no session source composed');
    }
    return laneSessionEvents;
  }

  const recorded = (kind: 'opencode' | 'agy', overrides: Record<string, unknown> = {}) =>
    attempt({
      worktreePath: worktree,
      state: 'running',
      createdAtIso: '2026-12-22T09:59:00.000Z',
      sessionId: kind === 'opencode' ? 'ses_test' : null,
      completionReceipt: null,
      runner: runner(kind, { remotePort: kind === 'opencode' ? 4096 : null, ...overrides }),
    });

  const textsOf = (result: ReadLaneSessionEventsResult) => result.events.flatMap((event) => event.text ?? []);

  it.each(['opencode', 'agy'] as const)('reads an %s session under the installation live-tail policy', async (kind) => {
    const summaries = await composed().readEvents({ attempt: recorded(kind) });
    const full = await composed('full').readEvents({ attempt: recorded(kind) });

    expect(summaries.outcome).toBe('read');
    expect(summaries.events.length).toBeGreaterThan(0);
    expect(textsOf(summaries)).toEqual([]);
    expect(textsOf(full).length).toBeGreaterThan(0);
  });

  it('is unavailable when the recorded host cannot be resolved', async () => {
    for (const kind of ['opencode', 'agy'] as const) {
      const result = await composed().readEvents({ attempt: recorded(kind, { hostName: 'absent' }) });
      expect(result).toMatchObject({ outcome: 'unavailable', events: [] });
    }
  });
});
