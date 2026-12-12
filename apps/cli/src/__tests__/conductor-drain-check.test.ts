// `conductor drain-check` CLI tests: the exit-code contract, one JSON line, and
// a real-directory run proving the command writes nothing.

import { mkdirSync, mkdtempSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import type { CheckDrainPort, CheckDrainResult } from '@fleet/work-execution';
import { afterEach, describe, expect, it } from 'vitest';

import { drainCheckCommand } from '../conductor-drain-check.js';

const NOW = '2026-12-12T12:00:00.000Z';
const roots: string[] = [];

function capture(): { out: string[]; err: string[]; stdout: (t: string) => void; stderr: (t: string) => void } {
  const out: string[] = [];
  const err: string[] = [];
  return { out, err, stdout: (t) => void out.push(t), stderr: (t) => void err.push(t) };
}

function fake(result: CheckDrainResult | Error): CheckDrainPort {
  return { checkDrain: async () => (result instanceof Error ? Promise.reject(result) : result) };
}

const DRAINED: CheckDrainResult = { outcome: 'drained', checkedAtIso: NOW, blockers: [], unverified: [], driverRunning: 'no' };

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe('conductor drain-check', () => {
  it('exits 0 and prints one JSON line when drained', async () => {
    const io = capture();
    expect(await drainCheckCommand([], io, { stateDir: '/x', now: () => NOW, check: fake(DRAINED) })).toBe(0);
    expect(io.out).toHaveLength(1);
    expect(io.out[0]!.endsWith('\n')).toBe(true);
    expect(JSON.parse(io.out[0]!)).toMatchObject({ outcome: 'drained', blockers: [] });
  });

  it('exits 1 and names the blocker when not drained', async () => {
    const io = capture();
    const result: CheckDrainResult = {
      ...DRAINED,
      outcome: 'not-drained',
      blockers: [{ kind: 'run-in-state', runId: 'run-1', state: 'gating', workOrderId: 'wo-1' }],
    };
    expect(await drainCheckCommand([], io, { stateDir: '/x', check: fake(result) })).toBe(1);
    expect(JSON.parse(io.out[0]!).blockers).toEqual(result.blockers);
  });

  it('exits 1, not a throw, when the check itself throws', async () => {
    const io = capture();
    expect(await drainCheckCommand([], io, { stateDir: '/x', check: fake(new Error('boom')) })).toBe(1);
    const doc = JSON.parse(io.out[0]!);
    expect(doc.outcome).toBe('not-drained');
    expect(JSON.stringify(doc)).not.toContain('boom');
  });

  it.each([[['--json']], [['extra']], [['--help']]])('exits 2 on arguments %j', async (argv) => {
    const io = capture();
    expect(await drainCheckCommand(argv, io, { stateDir: '/x', check: fake(DRAINED) })).toBe(2);
    expect(io.out).toEqual([]);
  });

  it('exits 2 without a state directory', async () => {
    const io = capture();
    expect(await drainCheckCommand([], io, { check: fake(DRAINED) })).toBe(2);
    expect(await drainCheckCommand([], io, { stateDir: ' ', check: fake(DRAINED) })).toBe(2);
  });

  it('on a real directory: absent stores and lock are not drained; present and idle is drained; nothing is written', async () => {
    const root = mkdtempSync(join(tmpdir(), 'drain-cli-'));
    roots.push(root);
    const stateDir = join(root, 'state');
    mkdirSync(stateDir);
    const env = { FLEET_CONDUCTOR_LOCK: join(root, 'conductor.lock') };

    const missing = capture();
    expect(await drainCheckCommand([], missing, { stateDir, env })).toBe(1);
    const kinds = JSON.parse(missing.out[0]!).blockers.map((b: { kind: string }) => b.kind);
    expect(kinds).toContain('unreadable');
    expect(kinds).toContain('probe-unknown');

    for (const file of ['lane-runs.json', 'run-journal.json', 'work-orders.json']) writeFileSync(join(stateDir, file), '[]');
    writeFileSync(join(root, 'conductor.lock'), '');
    const listing = (): string[] => readdirSync(root, { recursive: true }).map((n) => `${String(n)}:${statSync(join(root, String(n))).mtimeMs}`).sort();
    const before = listing();
    const idle = capture();
    expect(await drainCheckCommand([], idle, { stateDir, env })).toBe(0);
    expect(JSON.parse(idle.out[0]!).outcome).toBe('drained');
    expect(listing()).toEqual(before);
  });

  it('on a real directory: corrupt stores are unreadable, exit 1, and the directory is unchanged', async () => {
    const root = mkdtempSync(join(tmpdir(), 'drain-cli-'));
    roots.push(root);
    const stateDir = join(root, 'state');
    mkdirSync(stateDir);
    const env = { FLEET_CONDUCTOR_LOCK: join(root, 'conductor.lock') };
    writeFileSync(join(stateDir, 'lane-runs.json'), '{not json');
    writeFileSync(join(stateDir, 'run-journal.json'), '[]');
    writeFileSync(join(stateDir, 'work-orders.json'), '\u0000garbage');
    writeFileSync(join(root, 'conductor.lock'), '');
    const listing = (): string[] =>
      readdirSync(root, { recursive: true })
        .map((n) => `${String(n)}:${statSync(join(root, String(n))).mtimeMs}:${statSync(join(root, String(n))).size}`)
        .sort();
    const before = listing();
    const io = capture();
    expect(await drainCheckCommand([], io, { stateDir, env })).toBe(1);
    const blockers = JSON.parse(io.out[0]!).blockers as { kind: string; store?: string }[];
    expect(blockers).toContainEqual({ kind: 'unreadable', store: 'lane-runs' });
    expect(blockers).toContainEqual({ kind: 'unreadable', store: 'work-orders' });
    expect(listing()).toEqual(before);
  });
});
