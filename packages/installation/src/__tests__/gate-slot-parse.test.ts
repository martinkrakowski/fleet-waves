import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import { loadInstallation } from '../load.js';
import { deriveInstallationModel } from '../model.js';
import { parseInstallation } from '../parse.js';

/** A minimal valid v2 file: one host with both required roles and a runner. */
const validV2 = {
  schemaVersion: 2,
  hosts: {
    'lane-host': {
      transport: 'local',
      worktreeRoot: '/srv/fleet/worktrees',
      roles: ['orchestrator', 'lane-runner'],
      runner: {
        kind: 'opencode',
        port: 46000,
        capabilities: {
          networkEgressRestricted: true,
          cpuAndMemoryLimited: true,
          processTreeTermination: true,
          filesystemScope: 'scoped-worktree',
        },
        maxLanes: 2,
      },
    },
  },
  tools: ['opencode'],
  seats: [
    {
      id: 'implementer',
      tool: 'opencode',
      model: 'example-provider/example-model',
      roles: ['implementer'],
      costClass: 'plan-quota',
    },
  ],
  chains: { implementer: [{ seatId: 'implementer' }] },
  policy: { forbiddenRoutes: [{ tool: 'example-tool', modelPattern: 'example-*' }] },
  shelf: { provider: 'local' },
  forge: { mode: 'github', owner: 'example-owner', repo: 'example-repo' },
  verification: { procedures: { gate: { command: 'yarn', args: ['test'] } } },
};

const withGateSlot = (gateSlot: unknown) => ({
  ...validV2,
  hosts: {
    ...validV2.hosts,
    'lane-host': {
      ...validV2.hosts['lane-host'],
      runner: { ...validV2.hosts['lane-host'].runner, gateSlot },
    },
  },
});

describe('parseInstallation runner.gateSlot parse edges (CL-11)', () => {
  it('refuses a gateSlot that is null, an array or not an object', () => {
    for (const gateSlot of [null, [], 'x']) {
      expect(parseInstallation(withGateSlot(gateSlot))).toEqual({
        ok: false,
        errors: ['hosts.lane-host.runner.gateSlot: must be an object'],
      });
    }
  });

  it('refuses slot counts that are not integers 1 or greater', () => {
    for (const slots of [1.5, '8', -1]) {
      expect(parseInstallation(withGateSlot({ path: '/usr/local/bin/gate-slot', slots }))).toEqual({
        ok: false,
        errors: ['hosts.lane-host.runner.gateSlot.slots: must be an integer 1 or greater'],
      });
    }
  });

  it('refuses a missing, non-string or empty path', () => {
    expect(parseInstallation(withGateSlot({ slots: 8 }))).toEqual({
      ok: false,
      errors: ['hosts.lane-host.runner.gateSlot.path: required'],
    });
    for (const path of [5, '']) {
      expect(parseInstallation(withGateSlot({ path, slots: 8 }))).toEqual({
        ok: false,
        errors: ['hosts.lane-host.runner.gateSlot.path: must be an absolute path'],
      });
    }
  });

  it('accepts the 1 and 4096 slot bounds', () => {
    for (const slots of [1, 4096]) {
      expect(
        parseInstallation(withGateSlot({ path: '/usr/local/bin/gate-slot', slots })),
      ).toEqual({
        ok: true,
        installation: withGateSlot({ path: '/usr/local/bin/gate-slot', slots }),
      });
    }
  });

  it('trims a path padded with spaces', () => {
    const result = parseInstallation(
      withGateSlot({ path: '  /usr/local/bin/gate-slot  ', slots: 8 }),
    );
    expect(result.ok).toBe(true);
    if (!result.ok) {
      return;
    }
    expect(result.installation.hosts?.['lane-host']?.runner?.gateSlot).toEqual({
      path: '/usr/local/bin/gate-slot',
      slots: 8,
    });
  });
});

/** The gate slot block the cache-root tests read: a path, a slot count and a cache root. */
const gateSlotWith = (cacheRoot: unknown) => ({
  path: '/usr/local/bin/gate-slot',
  slots: 8,
  cacheRoot,
});

describe('parseInstallation runner.gateSlot cacheRoot', () => {
  it('reads cacheRoot into the model', () => {
    // Two made-up roots: one constant answer cannot pass this test.
    for (const cacheRoot of ['/srv/fleet/cache', '/srv/fleet/cache/lane-host']) {
      const result = parseInstallation(withGateSlot(gateSlotWith(cacheRoot)));
      expect(result.ok).toBe(true);
      if (!result.ok) {
        return;
      }
      const expected = { path: '/usr/local/bin/gate-slot', slots: 8, cacheRoot };
      expect(result.installation.hosts?.['lane-host']?.runner?.gateSlot).toEqual(expected);
      const { model } = deriveInstallationModel(result.installation);
      expect(model.hosts['lane-host']?.runner?.gateSlot).toEqual(expected);
    }
  });

  it('leaves cacheRoot out of the model when it is absent', () => {
    const result = parseInstallation(withGateSlot({ path: '/usr/local/bin/gate-slot', slots: 8 }));
    expect(result.ok).toBe(true);
    if (!result.ok) {
      return;
    }
    const gateSlot = result.installation.hosts?.['lane-host']?.runner?.gateSlot;
    // The exact keys of the block: no cacheRoot is filled in, not even as undefined.
    expect(Object.keys(gateSlot ?? {})).toEqual(['path', 'slots']);
    expect(gateSlot).not.toHaveProperty('cacheRoot');
    const { model } = deriveInstallationModel(result.installation);
    expect(model.hosts['lane-host']?.runner?.gateSlot).not.toHaveProperty('cacheRoot');
  });

  it('refuses a cacheRoot that is not an absolute path', () => {
    for (const cacheRoot of ['cache/root', 'relative/cache', '']) {
      const result = parseInstallation(withGateSlot(gateSlotWith(cacheRoot)));
      expect(result).toEqual({
        ok: false,
        errors: ['hosts.lane-host.runner.gateSlot.cacheRoot: must be an absolute path'],
      });
    }
  });

  it('refuses a cacheRoot that is not a clean path', () => {
    // The root folder is refused as well, also when written as `//` or `/.`.
    for (const cacheRoot of [
      '/',
      '//',
      '/.',
      '/srv//cache',
      '/srv/./cache',
      '/srv/../cache',
      '/srv/cache/',
      '/srv/ca\u0001che',
      `/${'a'.repeat(4096)}`,
    ]) {
      const result = parseInstallation(withGateSlot(gateSlotWith(cacheRoot)));
      expect(result).toEqual({
        ok: false,
        errors: [
          'hosts.lane-host.runner.gateSlot.cacheRoot: must be an absolute path other than "/" with no empty, "." or ".." segment, trailing slash or control character',
        ],
      });
    }
  });

  it('refuses an accessor as cacheRoot and does not run it', () => {
    let ran = false;
    const block = { path: '/usr/local/bin/gate-slot', slots: 8 };
    Object.defineProperty(block, 'cacheRoot', {
      enumerable: true,
      get() {
        ran = true;
        return '/srv/fleet/cache';
      },
    });
    const result = parseInstallation(withGateSlot(block));
    expect(ran).toBe(false);
    expect(result).toEqual({
      ok: false,
      errors: ['hosts.lane-host.runner.gateSlot.cacheRoot: must be a plain data property'],
    });
  });

  it('refuses a cacheRoot that overlaps the worktreeRoot of its host', () => {
    for (const cacheRoot of [
      '/srv/fleet/worktrees',
      '/srv/fleet/worktrees/cache',
      '/srv/fleet',
    ]) {
      const result = parseInstallation(withGateSlot(gateSlotWith(cacheRoot)));
      expect(result).toEqual({
        ok: false,
        errors: [
          'hosts.lane-host.runner.gateSlot.cacheRoot: must not be, lie inside or contain the worktreeRoot of its host',
        ],
      });
    }
  });

  it('refuses a cacheRoot that overlaps the worktreeRoot after normalizing dot segments', () => {
    const base = validV2.hosts['lane-host'];
    const withDottedRoot = (cacheRoot: string) => ({
      ...validV2,
      hosts: {
        ...validV2.hosts,
        'lane-host': {
          ...base,
          worktreeRoot: '/srv/fleet/./worktrees',
          runner: { ...base.runner, gateSlot: gateSlotWith(cacheRoot) },
        },
      },
    });
    for (const cacheRoot of [
      '/srv/fleet/worktrees',
      '/srv/fleet/worktrees/cache',
      '/srv/fleet',
    ]) {
      expect(parseInstallation(withDottedRoot(cacheRoot))).toEqual({
        ok: false,
        errors: [
          'hosts.lane-host.runner.gateSlot.cacheRoot: must not be, lie inside or contain the worktreeRoot of its host',
        ],
      });
    }
  });

  it('accepts a cacheRoot beside the worktreeRoot with the same first letters', () => {
    for (const cacheRoot of ['/srv/fleet/worktrees-cache', '/srv/fleet/worktrees2']) {
      const result = parseInstallation(withGateSlot(gateSlotWith(cacheRoot)));
      expect(result.ok).toBe(true);
      if (!result.ok) {
        return;
      }
      expect(result.installation.hosts?.['lane-host']?.runner?.gateSlot?.cacheRoot).toBe(cacheRoot);
    }
  });
});

describe('the gate slot cache root at the decoded boundary', () => {
  // The installation text is decoded once, at the boundary, by the loader; every later
  // read uses that decoded value. Parsed text holds no accessor and no trap, so none is
  // built here. Every refusal below is a typed result, never a named thrown error:
  // parseInstallation answers { ok: false } and loadInstallation answers
  // { status: 'invalid' }.
  //
  // A positive accept assertion alone would still pass if the reader were replaced by an
  // identity function, and an "the key is absent" assertion alone would still pass if the
  // reader filled in a default. The accept test reads two different roots, the absent
  // test names the exact keys of the block, and every refusal test asserts its exact
  // fixed error, so neither a constant nor an identity passes this suite.

  it('bounded bytes: a file over the 1 MiB limit is refused before parsing with a typed invalid result', () => {
    const directory = mkdtempSync(join(tmpdir(), 'gate-slot-cap-'));
    try {
      const file = join(directory, 'fleet.json');
      const text =
        JSON.stringify(withGateSlot(gateSlotWith('/srv/fleet/cache'))) + ' '.repeat(1024 * 1024);
      writeFileSync(file, text, 'utf8');
      expect(() => loadInstallation({ file, env: {} })).not.toThrow();
      expect(loadInstallation({ file, env: {} })).toEqual({
        status: 'invalid',
        file,
        errors: [`${file}: unreadable`],
      });
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it('schema validation: text that does not parse is refused with a typed invalid result', () => {
    const directory = mkdtempSync(join(tmpdir(), 'gate-slot-json-'));
    try {
      const file = join(directory, 'fleet.json');
      writeFileSync(file, '{ "hosts": { "lane-host": { "runner": { "gateSlot": ', 'utf8');
      expect(() => loadInstallation({ file, env: {} })).not.toThrow();
      expect(loadInstallation({ file, env: {} })).toEqual({
        status: 'invalid',
        file,
        errors: [`${file}: invalid JSON`],
      });
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it('schema validation: an absent cacheRoot is accepted and a null, a number and an object are refused with a typed { ok: false } result', () => {
    const absent = parseInstallation(withGateSlot({ path: '/usr/local/bin/gate-slot', slots: 8 }));
    expect(absent.ok).toBe(true);
    for (const cacheRoot of [null, 7, { path: '/srv/fleet/cache' }]) {
      const result = parseInstallation(withGateSlot(gateSlotWith(cacheRoot)));
      expect(result).toEqual({
        ok: false,
        errors: ['hosts.lane-host.runner.gateSlot.cacheRoot: must be an absolute path'],
      });
    }
  });

  it('exact keys: an unknown key beside cacheRoot is refused with a typed { ok: false } unknown-key error', () => {
    const result = parseInstallation(
      withGateSlot({
        path: '/usr/local/bin/gate-slot',
        slots: 8,
        cacheRoot: '/srv/fleet/cache',
        extra: true,
      }),
    );
    expect(result).toEqual({
      ok: false,
      errors: ['hosts.lane-host.runner.gateSlot: unknown key'],
    });
  });

  it('reserved keys: __proto__, constructor and prototype beside cacheRoot are refused and change no prototype', () => {
    for (const key of ['__proto__', 'constructor', 'prototype']) {
      const block = JSON.parse(
        `{"path":"/usr/local/bin/gate-slot","slots":8,"cacheRoot":"/srv/fleet/cache","${key}":{"polluted":true}}`,
      );
      const result = parseInstallation(withGateSlot(block));
      expect(result).toEqual({
        ok: false,
        errors: ['hosts.lane-host.runner.gateSlot: unknown key'],
      });
      expect((Object.prototype as Record<string, unknown>).polluted).toBeUndefined();
      expect(Object.getPrototypeOf(block)).toBe(Object.prototype);
    }
  });

  it('an array or an array-like cacheRoot is refused with a typed { ok: false } result', () => {
    for (const cacheRoot of [['/srv/fleet/cache'], { 0: '/srv/fleet/cache', length: 1 }]) {
      const result = parseInstallation(withGateSlot(gateSlotWith(cacheRoot)));
      expect(result).toEqual({
        ok: false,
        errors: ['hosts.lane-host.runner.gateSlot.cacheRoot: must be an absolute path'],
      });
    }
  });
});
