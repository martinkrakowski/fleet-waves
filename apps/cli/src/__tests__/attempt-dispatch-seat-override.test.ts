/** `attempt dispatch` through the CLI: a seat override in its declared shape only. Stub runner. */
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import * as path from 'node:path';

import { afterAll, describe, expect, it } from 'vitest';

import { sha256HexDigest } from '@fleet/work-execution';

import { createFleetCliRuntime } from '../composition.js';
import { runCli } from '../index.js';

const suiteDir = realpathSync(mkdtempSync(path.join(tmpdir(), 'fleet-cli-seat-override-')));
afterAll(() => rmSync(suiteDir, { recursive: true, force: true }));

/** A state directory holding an approved work order and a reservation, and the request to dispatch it. */
async function prepare(name: string) {
  const stateDir = path.join(suiteDir, name, 'state');
  const worktreePath = path.join(suiteDir, name, 'lane');
  mkdirSync(path.join(worktreePath, '.lane'), { recursive: true });
  const git = (...args: string[]) => execFileSync('git', ['-C', worktreePath, ...args], { encoding: 'utf8' }).trim();
  git('init', '-q');
  writeFileSync(path.join(worktreePath, '.gitignore'), '.lane/\n');
  git('add', '.');
  git('-c', 'user.email=a@example.invalid', '-c', 'user.name=t', '-c', 'commit.gpgsign=false', 'commit', '-qm', 'init');
  const baseCommit = git('rev-parse', 'HEAD');
  const manifest = JSON.stringify({ modelAssignment: { model: 'provider-a/model-1' } });
  writeFileSync(path.join(worktreePath, '.lane', 'brief.md'), '# brief\n');
  writeFileSync(path.join(worktreePath, '.lane', 'brief-manifest.json'), manifest);

  const runtime = createFleetCliRuntime({
    stateDir,
    runnerRemotePort: 4166,
    runSubprocess: async () => ({ exitCode: 0, stdout: '{"sessionID":"ses_1"}', stderr: '' }),
  });
  const at = '2026-10-15T10:00:00.000Z';
  await runtime.execution.workOrderRepository.saveWorkOrder({
    id: 'wo-1', projectId: 'p', taskId: 't', laneId: 'l', repository: 'github.com/org/repo',
    state: 'implementing', revision: 1, baseCommit, ownedPaths: ['src/'], policyRevision: 'pol',
    prerequisiteWorkOrderIds: [], createdAtIso: at, updatedAtIso: at,
  });
  await runtime.execution.reserveExecutionCapacity.reserveExecutionCapacity({
    reservationId: 'res-1', attemptId: 'a-1', workOrderId: 'wo-1', hostId: 'h',
    worktreePath, maxSlots: 1, seatTool: 'opencode', nowIso: at,
  });
  const request = {
    attemptId: 'a-1', workOrderId: 'wo-1', worktreePath, baseCommit,
    briefDigest: sha256HexDigest(`# brief\n\n${manifest}`),
  };
  const dispatch = async (args: readonly string[]) => {
    const out: string[] = [];
    const io = { stdout: (text: string) => out.push(text), stderr: () => {} };
    const code = await runCli(['attempt', 'dispatch', ...args], io, runtime);
    return { code, result: JSON.parse(out.join('')) as Record<string, unknown> };
  };
  const stateFiles = () =>
    readdirSync(stateDir, { recursive: true, withFileTypes: true })
      .filter((entry) => entry.isFile())
      .map((entry) => path.join(entry.parentPath, entry.name))
      .sort()
      .map((file) => [file, readFileSync(file, 'utf8')]);
  return { request, dispatch, stateFiles };
}

const override = { model: 'provider-b/other-1', reason: 'why', setBy: 'op', expiresAtIso: '2099-01-01T00:00:00.000Z' };

describe('attempt dispatch seat override shape', () => {
  it('refuses a nested object in the JSON form and leaves the state directory unchanged', async () => {
    const { request, dispatch, stateFiles } = await prepare('json');
    const before = stateFiles();
    const seatOverride = { ...override, extra: { a: { b: { c: { d: { e: 'deep' } } } } } };

    const { code, result } = await dispatch(['--json', JSON.stringify({ ...request, seatOverride })]);

    expect(code).toBe(1);
    expect(result).toEqual({
      outcome: 'refused',
      reason: 'Seat override accepts only model, seatTool, agent, variant, reason, setBy and expiresAtIso',
    });
    expect(stateFiles()).toEqual(before);
  });

  it('refuses a seat tool that differs from the reserved tool and leaves the state directory unchanged', async () => {
    const { request, dispatch, stateFiles } = await prepare('tool');
    const before = stateFiles();
    const seatOverride = { ...override, seatTool: 'agy' };

    const { code, result } = await dispatch(['--json', JSON.stringify({ ...request, seatOverride })]);

    expect(code).toBe(1);
    expect(result).toEqual({
      outcome: 'refused',
      reason: 'Seat override tool does not match the reservation seat tool',
    });
    expect(stateFiles()).toEqual(before);
  });

  it('starts from the flag form with the declared fields', async () => {
    const { request, dispatch } = await prepare('flags');
    const flags = Object.entries(request).flatMap(([key, value]) => [`--${key}`, value]);

    const { code, result } = await dispatch([
      ...flags,
      '--seatOverride', `${override.model}:high`,
      '--overrideReason', override.reason,
      '--overrideSetBy', override.setBy,
      '--overrideExpiresAt', override.expiresAtIso,
    ]);

    expect([code, result.outcome]).toEqual([0, 'started']);
    expect(result.attempt).toMatchObject({ seatOverride: { ...override, variant: 'high' } });
  });

  it('refuses a date-only, unzoned, second-less, or impossible-calendar seat override expiry and leaves the state directory unchanged', async () => {
    const { request, dispatch, stateFiles } = await prepare('expiry-shape');
    const before = stateFiles();
    const invalid = [
      '2099-01-01',
      '2099-01-01T00:00:00',
      '2099-01-01T00:00Z',
      ' 2099-01-01T00:00:00Z ',
      '2099-01-01T00:00:00.1234567890Z',
      'Jan 1, 2099',
      '2099-02-30T00:00:00Z',
      '2100-02-29T00:00:00Z',
    ];

    for (const expiresAtIso of invalid) {
      const seatOverride = { ...override, expiresAtIso };
      const { code, result } = await dispatch(['--json', JSON.stringify({ ...request, seatOverride })]);

      expect(code, expiresAtIso).toBe(1);
      expect(result, expiresAtIso).toEqual({
        outcome: 'refused',
        reason: 'Seat override expiresAtIso must be a calendar-valid zoned ISO-8601 instant',
      });
    }
    expect(stateFiles()).toEqual(before);
  });

  it('accepts a zoned seat override expiry with Z, numeric offset, or leap day and refuses expiry at or before now', async () => {
    for (const [name, expiresAtIso] of [
      ['expiry-z', '2099-01-01T00:00:00Z'],
      ['expiry-offset', '2099-01-01T00:00:00+05:30'],
      ['expiry-leap', '2096-02-29T12:00:00Z'],
    ] as const) {
      const { request, dispatch } = await prepare(name);
      const seatOverride = { ...override, expiresAtIso };
      const { code, result } = await dispatch(['--json', JSON.stringify({ ...request, seatOverride })]);

      expect([code, result.outcome], expiresAtIso).toEqual([0, 'started']);
    }

    const { request, dispatch } = await prepare('expiry-past');
    const nowIso = '2026-10-15T10:00:00.000Z';
    for (const expiresAtIso of ['2026-10-15T10:00:00Z', '2020-01-01T00:00:00Z']) {
      const seatOverride = { ...override, expiresAtIso };
      const { code, result } = await dispatch(['--json', JSON.stringify({ ...request, nowIso, seatOverride })]);

      expect(code, expiresAtIso).toBe(1);
      expect(result, expiresAtIso).toEqual({
        outcome: 'refused',
        reason: `Seat override expired at ${expiresAtIso}`,
      });
    }

    // An expiry at or before now that names no zone is refused by the shape
    // rule, which runs before the expiry rule.
    const unzoned = '2020-01-01T00:00:00';
    const { code, result } = await dispatch([
      '--json',
      JSON.stringify({ ...request, nowIso, seatOverride: { ...override, expiresAtIso: unzoned } }),
    ]);

    expect(code).toBe(1);
    expect(result).toEqual({
      outcome: 'refused',
      reason: 'Seat override expiresAtIso must be a calendar-valid zoned ISO-8601 instant',
    });
  });
});
