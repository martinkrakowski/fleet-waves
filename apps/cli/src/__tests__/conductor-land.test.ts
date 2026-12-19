// `conductor land adopt` CLI tests.
/**
 * Driven over a fake runtime (policy answer, halt and pause reads only; there
 * is no forge write port) with fact ports injected through the deps seam and,
 * for the stored record, a temporary state directory. Nothing points at a real
 * state directory.
 */

import { existsSync, mkdtempSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';

import type { FleetCliRuntime } from '../composition.js';
import { createFleetCliRuntime } from '../composition.js';
import { conductorCommand, type ConductorCliOptions } from '../conductor.js';
import { landCommand, landRepositoryDigest, readLandAdoptFlags, type LandCommandDeps } from '../conductor-land.js';
import * as landPorts from '../conductor-land-ports.js';
import type { CliIo } from '../index.js';

const NOW = '2026-12-12T11:00:00.000Z';
const REPO = { owner: 'example', repo: 'example' };
const HEAD = 'a'.repeat(40);
const META = { labels: ['tier:2'], isDraft: false, headBranch: 'helper/x', baseBranch: 'main', isForkPullRequest: false };
const CARRY = { outcome: 'found', reviewedHeadOid: HEAD, carry: 'reviewed-head', reviewedPaths: ['src/a.ts'] };
const RECEIPT = { outcome: 'found', headLinePresent: true, receiptDigest: 'c'.repeat(64), receiptKind: 'luna-review', receiptModelFamily: 'family-x' };
const ARGS = ['adopt', '--pr', '12', '--tier', '2', '--adopter', 'orchestrator'];

interface CapturedIo extends CliIo {
  readonly out: string[];
  readonly err: string[];
}

function captureIo(): CapturedIo {
  const out: string[] = [];
  const err: string[] = [];
  return { out, err, stdout: (text) => void out.push(text), stderr: (text) => void err.push(text) };
}

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'land-cli-'));
  dirs.push(dir);
  return dir;
}

type PolicyAnswer = 'off' | 'shadow' | 'live' | 'absent' | 'unknown' | 'throws' | 'other-repo';

function makeRuntime(policy: PolicyAnswer): { runtime: FleetCliRuntime; policyReads: ReturnType<typeof vi.fn> } {
  const policyReads = vi.fn(async () => {
    if (policy === 'throws') throw new Error('x');
    if (policy === 'unknown') return { outcome: 'unknown', reason: 'policy-invalid' };
    const entry = {
      ...(policy === 'other-repo' ? { owner: 'other', repo: 'other' } : REPO),
      ...(policy === 'off' || policy === 'shadow' || policy === 'live' ? { landAdoption: policy } : {}),
    };
    return { outcome: 'known', policyRevision: 'r', repositories: [entry], daemon: {} };
  });
  const runtime = {
    installation: { forge: { mode: 'github', ...REPO } },
    daemon: {
      mergePolicy: { readMergePolicy: policyReads },
      killallTrainPause: { read: async () => ({ status: 'clear' }) },
    },
    conductor: { halt: { read: async () => ({ state: 'clear', record: null }) } },
  } as unknown as FleetCliRuntime;
  return { runtime, policyReads };
}

/** A runtime whose installation names no forge repository at all. */
function makeRuntimeWithoutForge(): { runtime: FleetCliRuntime; policyReads: ReturnType<typeof vi.fn> } {
  const policyReads = vi.fn(async () => ({ outcome: 'known' as const, policyRevision: 'r', repositories: [], daemon: {} }));
  const runtime = {
    installation: {},
    daemon: {
      mergePolicy: { readMergePolicy: policyReads },
      killallTrainPause: { read: async () => ({ status: 'clear' }) },
    },
    conductor: { halt: { read: async () => ({ state: 'clear', record: null }) } },
  } as unknown as FleetCliRuntime;
  return { runtime, policyReads };
}

function fakeDeps(overrides: Partial<LandCommandDeps> = {}, withRestricted = true) {
  const put = vi.fn(async (request: { record: never }) => ({ outcome: 'saved' as const, record: request.record }));
  const read = vi.fn(async () => ({ status: 'missing' as const }));
  const deps: LandCommandDeps = {
    meta: { read: async () => ({ outcome: 'found', meta: META }) },
    receipt: { read: async () => RECEIPT as never },
    carry: { read: async () => CARRY as never },
    ...(withRestricted ? { readRestrictedPaths: async () => ['restricted-root'] } : {}),
    repository: { read, put } as never,
    ...overrides,
  };
  return { deps, put, read };
}

async function run(
  argv: readonly string[],
  policy: PolicyAnswer,
  deps: LandCommandDeps,
  stateDir: string | null = '/state-dir-example',
) {
  const io = captureIo();
  const { runtime, policyReads } = makeRuntime(policy);
  const options: ConductorCliOptions = { now: () => NOW, ...(stateDir !== null ? { stateDir } : {}) };
  const code = await landCommand(argv, io, runtime, options, deps);
  return { code, io, policyReads, json: io.out.length > 0 ? JSON.parse(io.out.join('')) : null };
}

describe('readLandAdoptFlags', () => {
  it('reads the required flags, one mode and owner-ok entries', () => {
    const io = captureIo();
    const flags = readLandAdoptFlags(
      ['--pr=12', '--tier', '1', '--adopter', 'orch', '--shadow', '--owner-ok', 'one-way-door,ref-1,2026-12-12T10:00:00Z'], io);
    expect(flags).toMatchObject({ pr: 12, tier: 1, adopter: 'orch', mode: 'shadow' });
    expect(flags?.ownerOk).toHaveLength(1);
  });

  it.each([
    [['--tier', '2', '--adopter', 'a', '--dry-run']],
    [['--pr', '1', '--tier', '2', '--adopter', 'a']],
    [['--pr', '1', '--tier', '2', '--adopter', 'a', '--dry-run', '--shadow']],
    [['--pr', '1', '--tier', '2', '--adopter', 'a', '--live']],
    [['--pr', '1', '--tier', '3', '--adopter', 'a', '--dry-run']],
    [['--pr', '0', '--tier', '2', '--adopter', 'a', '--dry-run']],
    [['--pr', '1', '--pr', '2', '--tier', '2', '--adopter', 'a', '--dry-run']],
    [['--pr', '1', '--tier', '2', '--adopter', 'a b', '--dry-run']],
    [['--pr', '1', '--tier', '2', '--adopter', 'a', '--dry-run', '--git-dir', '/x']],
    [['--pr', '1', '--tier', '2', '--adopter', 'a', '--dry-run', '--owner-ok', 'bogus,r,2026-12-12T10:00:00Z']],
    [['--pr', '1', '--tier', '2', '--adopter', 'a', '--dry-run', 'extra']],
    [['--pr', '1', '--tier', '2', '--adopter', 'a', '--dry-run', '--owner-ok', 'one-way-door,ref-1,2026-99-99T00:00:00Z']],
    [['--pr', '1', '--tier', '2', '--adopter', 'a', '--dry-run', '--owner-ok', 'one-way-door,ref-1,yesterday']],
  ])('refuses %j as a usage error', (argv) => {
    const io = captureIo();
    expect(readLandAdoptFlags(argv, io)).toBeNull();
    expect(io.err.join('')).toContain('conductor land adopt');
  });
});

describe('landCommand usage and dispatch', () => {
  it('exits 2 with no port touched for usage errors, an unknown subcommand and a missing state dir', async () => {
    const { deps, put, read } = fakeDeps();
    const cases: readonly [readonly string[], string | null][] = [
      [[], '/s'], [['nope'], '/s'], [['adopt'], '/s'], [[...ARGS, '--shadow'], null],
    ];
    for (const [argv, stateDir] of cases) {
      const result = await run(argv, 'shadow', deps, stateDir);
      expect(result.code).toBe(2);
      expect(result.policyReads).not.toHaveBeenCalled();
    }
    expect(put).not.toHaveBeenCalled();
    expect(read).not.toHaveBeenCalled();
  });

  it('is reached through conductorCommand and other subcommands keep their usage error', async () => {
    const io = captureIo();
    const { runtime } = makeRuntime('off');
    expect(await conductorCommand(['land'], io, runtime, { now: () => NOW, stateDir: '/s' })).toBe(2);
    expect(io.err.join('')).toContain('Unknown conductor land subcommand');
    expect(io.err.join('')).toContain('fleet-v2 conductor land adopt');
  });
});

describe('landAdoption gate for --shadow', () => {
  it.each(['off', 'absent', 'unknown', 'throws', 'other-repo'] as const)(
    'refuses --shadow when the policy is %s: exit 1, no write, use case not reached',
    async (policy) => {
      const { deps, put, read } = fakeDeps();
      const result = await run([...ARGS, '--shadow'], policy, deps);
      expect(result.code).toBe(1);
      expect(result.json.outcome).toBe('refused');
      expect(result.json.reason).toBe('land-adoption-off');
      expect(put).not.toHaveBeenCalled();
      expect(read).not.toHaveBeenCalled();
    },
  );

  it('reads the policy on every call', async () => {
    const { deps } = fakeDeps();
    const first = await run([...ARGS, '--shadow'], 'shadow', deps);
    expect(first.policyReads).toHaveBeenCalledTimes(1);
  });

  it('allows --dry-run while the policy is off and never reads the policy', async () => {
    const { deps, put } = fakeDeps();
    const result = await run([...ARGS, '--dry-run'], 'off', deps);
    expect(result.policyReads).not.toHaveBeenCalled();
    expect(result.code).toBe(0);
    expect(result.json).toEqual({ outcome: 'verdict', ok: true, wrote: false });
    expect(put).not.toHaveBeenCalled();
  });

  it.each(['shadow', 'live'] as const)('records one shadow adoption when the policy is %s', async (policy) => {
    const { deps, put } = fakeDeps();
    const result = await run([...ARGS, '--shadow'], policy, deps);
    expect(result.code).toBe(0);
    expect(result.json).toEqual({ outcome: 'saved', pullRequest: 12, mode: 'shadow', wrote: true });
    expect(put).toHaveBeenCalledTimes(1);
    expect((put.mock.calls[0] as unknown as [{ record: { mode: string } }])[0].record.mode).toBe('shadow');
  });
});

describe('policy is read on every call', () => {
  it('a runtime whose policy flips from shadow to off refuses the second call', async () => {
    const { deps, put } = fakeDeps();
    const { runtime, policyReads } = makeRuntime('shadow');
    policyReads.mockResolvedValueOnce({ outcome: 'known', policyRevision: 'r', repositories: [{ ...REPO, landAdoption: 'shadow' }], daemon: {} } as never);
    policyReads.mockResolvedValueOnce({ outcome: 'known', policyRevision: 'r', repositories: [{ ...REPO, landAdoption: 'off' }], daemon: {} } as never);
    const options = { now: () => NOW, stateDir: '/state-dir-example' };
    const first = captureIo();
    expect(await landCommand([...ARGS, '--shadow'], first, runtime, options, deps)).toBe(0);
    const second = captureIo();
    expect(await landCommand([...ARGS, '--shadow'], second, runtime, options, deps)).toBe(1);
    expect(JSON.parse(second.out.join(''))).toEqual({ outcome: 'refused', reason: 'land-adoption-off', wrote: false });
    expect(policyReads).toHaveBeenCalledTimes(2);
    expect(put).toHaveBeenCalledTimes(1);
  });
});

describe('production bindings', () => {
  it('every exported fact port answers unavailable, and the restricted reader rejects', async () => {
    const key = { repositoryDigest: 'b'.repeat(64), pullRequest: 12 };
    expect(await landPorts.unavailableLandMeta.read(key)).toEqual({ outcome: 'unavailable', reason: landPorts.LAND_NO_SOURCE_REASON });
    expect(await landPorts.unavailableLandReceipt.read({ key, headOid: HEAD })).toEqual({ outcome: 'unavailable', reason: landPorts.LAND_NO_SOURCE_REASON });
    expect(await landPorts.unavailableLandCarry.read(key)).toEqual({ outcome: 'unavailable', reason: landPorts.LAND_NO_SOURCE_REASON });
    await expect(landPorts.unboundRestrictedPaths()).rejects.toThrow();
  });

  it.each(['--dry-run', '--shadow'] as const)(
    'with only a restricted-path reader injected, %s refuses on the unavailable facts and writes nothing',
    async (mode) => {
      const dir = tempDir();
      const io = captureIo();
      const { runtime } = makeRuntime('shadow');
      const code = await landCommand([...ARGS, mode], io, runtime, { now: () => new Date().toISOString(), stateDir: dir }, {
        readRestrictedPaths: async () => ['restricted-root'],
        env: {},
        runGh: async () => ({ exitCode: 1, stdout: '', stderr: '' }),
      });
      expect(code).toBe(1);
      const json = JSON.parse(io.out.join(''));
      expect(json).toMatchObject({ outcome: 'verdict', ok: false, wrote: false });
      expect(json.reasons).toEqual(expect.arrayContaining(['fork-pr', 'draft', 'receipt-head-missing', 'head-not-carryable']));
      expect(existsSync(join(dir, 'land-adoptions'))).toBe(false);
    },
  );
});

describe('refusals and exit codes', () => {
  it('land adopt refuses with repository-unknown and writes nothing when no forge repository is named', async () => {
    const dir = tempDir();
    const io = captureIo();
    const { deps, put, read } = fakeDeps();
    const { runtime, policyReads } = makeRuntimeWithoutForge();
    const code = await landCommand([...ARGS, '--shadow'], io, runtime, { now: () => NOW, stateDir: dir }, deps);
    expect(code).toBe(1);
    expect(JSON.parse(io.out.join(''))).toEqual({ outcome: 'refused', reason: 'repository-unknown', wrote: false });
    // The refusal comes before the policy read and before any store write.
    expect(policyReads).not.toHaveBeenCalled();
    expect(put).not.toHaveBeenCalled();
    expect(read).not.toHaveBeenCalled();
    expect(readdirSync(dir)).toEqual([]);
  });

  it('maps an unavailable fact to exit 1 and writes nothing', async () => {
    const { deps, put } = fakeDeps({ meta: { read: async () => ({ outcome: 'unavailable', reason: 'x' }) } });
    const result = await run([...ARGS, '--shadow'], 'shadow', deps);
    expect(result.code).toBe(1);
    expect(result.json.ok).toBe(false);
    expect(put).not.toHaveBeenCalled();
  });

  it('refuses with invalid-input when no restricted-path reader is bound, never an empty list', async () => {
    const { deps } = fakeDeps({}, false);
    const result = await run([...ARGS, '--dry-run'], 'off', deps);
    expect(result.code).toBe(1);
    expect(result.json).toEqual({ outcome: 'refused', reason: 'invalid-input', wrote: false });
  });

  it('with the production bindings and no source configured every fact is unavailable and nothing is adopted', async () => {
    const dir = tempDir();
    const io = captureIo();
    const { runtime } = makeRuntime('shadow');
    const code = await landCommand([...ARGS, '--shadow'], io, runtime, { now: () => NOW, stateDir: dir }, {
      env: {},
      runGh: async () => ({ exitCode: 1, stdout: '', stderr: '' }),
    });
    expect(code).toBe(1);
    expect(existsSync(join(dir, 'land-adoptions'))).toBe(false);
  });

  it('exists and an already-adopted verdict share one exit code (1) and neither writes', async () => {
    const dir = tempDir();
    const { runtime } = makeRuntime('shadow');
    const rest: LandCommandDeps = {
      meta: { read: async () => ({ outcome: 'found', meta: META }) },
      receipt: { read: async () => RECEIPT as never },
      carry: { read: async () => CARRY as never },
      readRestrictedPaths: async () => ['restricted-root'],
    };
    // The file store checks the deadline against the real clock, so this case uses it too.
    const options = { now: () => new Date().toISOString(), stateDir: dir };
    const ioFirst = captureIo();
    const first = await landCommand([...ARGS, '--shadow'], ioFirst, runtime, options, rest);
    expect(first).toBe(0);
    expect(readdirSync(join(dir, 'land-adoptions'))).toEqual([`${landRepositoryDigest(REPO)}-12.json`]);
    const ioSecond = captureIo();
    const second = await landCommand([...ARGS, '--shadow'], ioSecond, runtime, options, rest);
    expect(second).toBe(1);
    expect(JSON.parse(ioSecond.out.join(''))).toMatchObject({ outcome: 'verdict', ok: false, wrote: false });
    // The race answer: the store reports an existing record.
    const racing = fakeDeps({
      repository: {
        read: async () => ({ status: 'missing' }),
        put: async (request: { record: never }) => ({ outcome: 'exists', record: request.record }),
      } as never,
    });
    const third = await run([...ARGS, '--shadow'], 'shadow', racing.deps);
    expect(third.json.outcome).toBe('exists');
    expect(third.code).toBe(second);
  });

  it('prints codes only: no receipt text, path, adopter or approval reference', async () => {
    const { deps } = fakeDeps();
    const result = await run(
      [...ARGS, '--shadow', '--owner-ok', 'one-way-door,secret-ref-9,2026-12-12T10:00:00Z'], 'shadow', deps);
    const text = result.io.out.join('');
    for (const needle of ['secret-ref-9', 'orchestrator', 'src/a.ts', 'luna-review', HEAD]) {
      expect(text).not.toContain(needle);
    }
  });
});

describe('runtime construction', () => {
  it('creates no land-adoptions directory, and the command adds no policy read of its own for --dry-run', async () => {
    const dir = tempDir();
    const loader = vi.fn(() => {
      throw new Error('policy read');
    });
    // Composition already resolves the chain-refresh mode from the policy loader; that read is not new here.
    const runtime = createFleetCliRuntime({ stateDir: dir, loadInstallationForMergePolicy: loader as never });
    expect(existsSync(join(dir, 'land-adoptions'))).toBe(false);
    const afterConstruction = loader.mock.calls.length;
    const { deps } = fakeDeps();
    const io = captureIo();
    await landCommand([...ARGS, '--dry-run'], io, runtime, { now: () => NOW, stateDir: dir }, deps);
    expect(loader.mock.calls.length).toBe(afterConstruction);
    expect(existsSync(join(dir, 'land-adoptions'))).toBe(false);
  });
});

describe('no write port', () => {
  it('the command source constructs no forge write client', async () => {
    const source = await import('node:fs').then((fs) =>
      fs.readFileSync(new URL('../conductor-land.ts', import.meta.url), 'utf8'));
    expect(source).not.toMatch(/forgeWrite|postStatus|mergePullRequest|addLabel|createComment/);
  });
});

describe('the production receipt binding reads the installation seats', () => {
  const withSeats = (seats: readonly { model: string }[]) => {
    const { runtime } = makeRuntime('shadow');
    return { ...runtime, installation: { forge: { mode: 'github', ...REPO }, seats } } as unknown as FleetCliRuntime;
  };
  const adopt = async (runtime: FleetCliRuntime) => {
    const receiptDir = realpathSync(tempDir());
    writeFileSync(join(receiptDir, 'receipt-12'), `Head: ${HEAD}\nFamily: claude\n`);
    const { deps } = fakeDeps({ receipt: undefined, env: { FLEET_LAND_RECEIPT_DIR: receiptDir } });
    const io = captureIo();
    const code = await landCommand([...ARGS, '--dry-run'], io, runtime, { now: () => NOW, stateDir: '/state-dir-example' }, deps);
    return { code, json: JSON.parse(io.out.join('')) as { verdict?: { ok: boolean; reasons?: string[] } } };
  };

  it('accepts a known family at Tier 2 when a seat of that family is configured', async () => {
    const result = await adopt(withSeats([{ model: 'anthropic/claude-opus-5-5' }]));
    expect(JSON.stringify(result.json)).not.toContain('receipt-head-missing');
  });

  it('refuses at Tier 2 when no seat of that family is configured', async () => {
    for (const runtime of [withSeats([{ model: 'glm-5.3' }]), withSeats([])]) {
      expect(JSON.stringify((await adopt(runtime)).json)).toContain('receipt-head-missing');
    }
  });
});

