import { afterEach, describe, expect, it, vi } from 'vitest';

import * as installation from '@fleet/installation';
import { parseInstallation } from '@fleet/installation';

import { draftFromCurrent } from './current-draft.js';

vi.mock('@fleet/installation', async (importActual) => {
  const actual = await importActual<typeof import('@fleet/installation')>();
  return { ...actual, deriveInstallationModel: vi.fn(actual.deriveInstallationModel) };
});

const versionOne = () => ({
  schemaVersion: 1,
  runner: {
    agent: 'lane',
    model: 'vendor/model-a',
    remotePort: 4096,
    fallbackChain: [{ agent: 'lane', model: 'vendor/model-b' }],
  },
  reviewer: { agent: 'reviewer', model: 'vendor/model-c' },
  forge: { owner: 'example-owner', repo: 'example-repo' },
});

const versionTwo = () => ({
  schemaVersion: 2,
  hosts: {
    local: {
      transport: 'local',
      roles: ['orchestrator', 'lane-runner'],
      worktreeRoot: '/srv/worktrees',
      tmpDir: '/srv/tmp',
      runner: {
        kind: 'opencode',
        port: 4096,
        capabilities: {
          networkEgressRestricted: true,
          cpuAndMemoryLimited: false,
          processTreeTermination: true,
          filesystemScope: 'scoped-worktree',
        },
      },
    },
  },
  tools: ['opencode'],
  seats: [
    { id: 'a', tool: 'opencode', model: 'vendor/model-a', roles: ['implementer'], costClass: 'free' },
  ],
  chains: { implementer: [{ seatId: 'a' }] },
  forge: { mode: 'none' },
  verification: { procedures: { check: { command: 'true', args: ['--all'] } } },
  stateDir: '/srv/state',
});

function converted(value: unknown) {
  const result = draftFromCurrent(value);
  if (result.kind !== 'converted') {
    throw new Error(`expected a converted draft, got ${result.kind}`);
  }
  return result;
}

function keysDeep(value: unknown): string[] {
  if (typeof value !== 'object' || value === null) {
    return [];
  }
  return Object.entries(value).flatMap(([key, child]) => [key, ...keysDeep(child)]);
}

afterEach(() => {
  vi.mocked(installation.deriveInstallationModel).mockClear();
});

describe('draftFromCurrent', () => {
  it('returns no draft for a file the loader refuses', () => {
    const value = { ...versionOne(), unknownSection: {} };
    const loader = parseInstallation(value);

    const result = draftFromCurrent(value);

    expect(loader.ok).toBe(false);
    expect(result).toEqual({ kind: 'refused', errors: loader.ok ? [] : loader.errors });
  });

  it.each([null, 'text', [], { schemaVersion: 2, hosts: { length: 0 }, forge: { mode: 'none' } }])(
    'returns no draft for the malformed value %j',
    (value) => {
      const result = draftFromCurrent(value);

      expect(result.kind).toBe('refused');
      expect(result).not.toHaveProperty('candidate');
    },
  );

  it('converts a version 1 file into seats, chains, hosts and forge', () => {
    const { candidate, isolationRequired } = converted(versionOne());

    expect(isolationRequired).toBe(true);
    expect(candidate.schemaVersion).toBe(2);
    expect(Object.keys(candidate.hosts)).toEqual(['local']);
    expect(candidate['tools']).toEqual(['opencode']);
    expect(candidate['chains']).toEqual({
      implementer: [{ seatId: 'implementer' }, { seatId: 'implementer-fallback-1' }],
      reviewer: [{ seatId: 'reviewer' }],
    });
    expect(candidate['forge']).toEqual({ mode: 'github', owner: 'example-owner', repo: 'example-repo' });
    expect(candidate.hosts['local']).not.toHaveProperty('worktreeRoot');
  });

  it('never carries an asserted capability into a converted draft', () => {
    const { candidate } = converted(versionOne());
    const keys = keysDeep(candidate);

    expect(keys).toContain('runner');
    expect(keys).not.toContain('capabilities');
    expect(keys).not.toContain('source');
  });

  it('marks converted seats as paid', () => {
    const { candidate } = converted(versionOne());
    const seats = candidate['seats'] as { costClass: string }[];

    expect(seats.map((seat) => seat.costClass)).toEqual(['paid', 'paid', 'paid']);
  });

  it('leaves a missing forge open and never chooses none', () => {
    const value: Record<string, unknown> = versionOne();
    delete value['forge'];

    const { candidate } = converted(value);

    expect(Object.hasOwn(candidate, 'forge')).toBe(false);
  });

  it('refuses an accessor or a reserved key without running it', () => {
    const getter = vi.fn(() => ({ sshHost: 'builder' }));
    const top = Object.defineProperty(versionOne(), 'worktree', { get: getter, enumerable: true });
    const inner = versionOne();
    Object.defineProperty(inner.runner, 'host', { get: getter, enumerable: true });
    const reservedTop = JSON.parse('{"schemaVersion":1,"__proto__":{}}') as unknown;
    const reservedInner = { ...versionOne(), forge: { owner: 'o', repo: 'r', constructor: 'x' } };

    for (const value of [top, inner]) {
      expect(draftFromCurrent(value)).toEqual({
        kind: 'refused',
        errors: ['installation: must hold plain data properties only'],
      });
    }
    for (const value of [reservedTop, reservedInner]) {
      expect(draftFromCurrent(value)).toEqual({
        kind: 'refused',
        errors: ['installation: must not use a reserved key'],
      });
    }
    expect(getter).not.toHaveBeenCalled();
  });

  it.each(['__proto__', 'constructor', 'prototype'])(
    'refuses a version 1 ssh host named %s, which would become a key',
    (sshHost) => {
      const result = draftFromCurrent({ ...versionOne(), worktree: { sshHost } });

      expect(result).toEqual({
        kind: 'refused',
        errors: ['installation: must not use a reserved key'],
      });
    },
  );

  it('names the sections it did not carry', () => {
    const shelf = { baseUrl: 'https://shelf.example.test', keyFile: '/srv/shelf-key' };

    const result = converted({ ...versionOne(), shelf });

    expect(result.notCarried).toEqual(['shelf']);
    expect(JSON.stringify(result)).not.toContain('shelf.example.test');
    expect(JSON.stringify(result)).not.toContain('shelf-key');
    expect(converted(versionOne()).notCarried).toEqual([]);
  });

  it('returns no draft when the mapping reports an error', () => {
    vi.mocked(installation.deriveInstallationModel).mockReturnValueOnce({
      model: { schemaVersion: 2, hosts: {} },
      warnings: [],
      errors: ['reviewer.tool: must be a known review tool'],
    });

    expect(draftFromCurrent(versionOne())).toEqual({
      kind: 'refused',
      errors: ['reviewer.tool: must be a known review tool'],
    });
  });

  it('keeps every section of a version 2 file', () => {
    const value = versionTwo();

    const result = draftFromCurrent(value);

    expect(result).toEqual({ kind: 'current', candidate: versionTwo() });
    if (result.kind === 'current') {
      expect(result.candidate).not.toBe(value);
      expect(result.candidate.hosts['local']).not.toBe(value.hosts.local);
    }
  });

  it('a completed converted draft passes the loader', () => {
    const { candidate } = converted(versionOne());
    const local = candidate.hosts['local'];
    const completed = {
      ...candidate,
      hosts: {
        local: {
          ...local,
          roles: ['orchestrator', ...local.roles],
          worktreeRoot: '/srv/worktrees',
          runner: {
            ...local.runner,
            capabilities: versionTwo().hosts.local.runner.capabilities,
          },
        },
      },
    };

    expect(parseInstallation(completed)).toMatchObject({ ok: true });
  });
});
