import { describe, expect, it } from 'vitest';

import {
  AGY_SECURITY_TEXT_VERSION,
  isFleetInstallationV2,
  parseInstallation,
  writeInstallationV2,
} from '@fleet/installation';
import type { HostSection } from '@fleet/installation';

import { applyHostDraft } from '../draft.js';
import type { HostDraft } from '../draft.js';

/** An existing host entry that carries every contract field this lane adds. */
const existingHost = {
  transport: 'ssh',
  sshAlias: 'lane.fleet.example',
  container: 'fleet-runner',
  roleAliases: { 'lane-runner': 'lane-alias' },
  worktreeRoot: '/srv/fleet/worktrees',
  roles: ['lane-runner'],
  runner: {
    kind: 'opencode',
    port: 46000,
    tunnelOffset: 1,
  },
};

const current = {
  schemaVersion: 2,
  hosts: { 'lane-host': existingHost },
};

/** A draft over the same host: it carries the fields the draft manages only. */
const draft: HostDraft = {
  name: 'lane-host',
  host: {
    transport: 'ssh',
    sshAlias: 'lane.fleet.example',
    worktreeRoot: '/srv/fleet/worktrees-elsewhere',
    roles: ['lane-runner'],
    runner: {
      kind: 'opencode',
      port: 47000,
    },
  },
};

describe('applyHostDraft keeps the contract fields', () => {
  it('keeps the contract fields a draft does not manage', () => {
    const result = applyHostDraft(current, draft, 'edit');
    expect(result.ok).toBe(true);
    if (!result.ok) {
      throw new Error('the edit draft must apply');
    }
    const host = result.candidate.hosts['lane-host'];
    // The drafted values win for the fields the draft carries.
    expect(host.worktreeRoot).toBe('/srv/fleet/worktrees-elsewhere');
    expect(host.runner?.port).toBe(47000);
    // The fields the draft does not manage survive.
    expect(host.container).toBe('fleet-runner');
    expect(host.roleAliases).toEqual({ 'lane-runner': 'lane-alias' });
    expect(host.runner?.tunnelOffset).toBe(1);
  });

  it('an add draft adds none of them', () => {
    const result = applyHostDraft(
      { schemaVersion: 2, hosts: {} },
      draft,
      'add',
    );
    expect(result.ok).toBe(true);
    if (!result.ok) {
      throw new Error('the add draft must apply');
    }
    const host = result.candidate.hosts['lane-host'];
    expect(host.container).toBeUndefined();
    expect(host.roleAliases).toBeUndefined();
    expect(host.runner?.tunnelOffset).toBeUndefined();
    // The drafted fields are there as drafted.
    expect(host.runner?.port).toBe(47000);
  });
  it('an edit to a local host drops the old ssh alias and the aliases that need it', () => {
    const localDraft: HostDraft = {
      name: 'lane-host',
      host: {
        transport: 'local',
        worktreeRoot: '/srv/fleet/worktrees',
        roles: ['lane-runner'],
        runner: { kind: 'opencode', port: 47000 },
      },
    };
    const result = applyHostDraft(current, localDraft, 'edit');
    expect(result.ok).toBe(true);
    if (!result.ok) {
      throw new Error('the edit draft must apply');
    }
    const host = result.candidate.hosts['lane-host'];
    expect(host.sshAlias).toBeUndefined();
    expect(host.roleAliases).toBeUndefined();
    // The container and the tunnel offset are not alias-bound and survive.
    expect(host.container).toBe('fleet-runner');
    expect(host.runner?.tunnelOffset).toBe(1);
  });

  it('an edit keeps a role alias only for a role the drafted host still holds', () => {
    const multi = {
      schemaVersion: 2,
      hosts: {
        'lane-host': {
          ...existingHost,
          roles: ['lane-runner', 'verifier'],
          roleAliases: { 'lane-runner': 'lane-alias', verifier: 'verifier-alias' },
        },
      },
    };
    const result = applyHostDraft(multi, draft, 'edit');
    expect(result.ok).toBe(true);
    if (!result.ok) {
      throw new Error('the edit draft must apply');
    }
    expect(result.candidate.hosts['lane-host'].roleAliases).toEqual({
      'lane-runner': 'lane-alias',
    });
  });
});

/** Every host and opencode runner field of the types, all set. */
const fullHost: Required<Omit<HostSection, 'runner'>> = {
  transport: 'ssh',
  sshAlias: 'lane.fleet.example',
  container: 'fleet-runner',
  roleAliases: { 'lane-runner': 'lane-alias' },
  worktreeRoot: '/srv/fleet/worktrees',
  tmpDir: '/srv/fleet/tmp',
  roles: ['lane-runner'],
  ciRunnerSlots: [{ name: 'ci-1', unit: 'fleet-ci-1.service' }],
  hostd: { mode: 'shadow', sshAlias: 'agent.fleet.example' },
};

const fullCommonRunner = {
  port: 46000,
  rank: 7,
  availability: 'draining',
  tunnelOffset: 1,
  authFile: '/etc/fleet/auth.env',
  capabilities: {
    networkEgressRestricted: true,
    cpuAndMemoryLimited: true,
    processTreeTermination: true,
    filesystemScope: 'scoped-worktree',
  },
  maxLanes: 3,
  gateSlot: { path: '/usr/local/bin/gate-slot', slots: 4 },
  optional: true,
} as const;

const fullOpencodeRunner = {
  kind: 'opencode',
  ...fullCommonRunner,
  projects: ['alpha', 'beta'],
} as const;

const fullAgyRunner = {
  kind: 'agy',
  ...fullCommonRunner,
  agyMode: 'full',
  agyAcknowledgement: {
    textVersion: AGY_SECURITY_TEXT_VERSION,
    acceptedAt: '2026-01-02T03:04:05Z',
  },
  guard: { sshAlias: 'guard.fleet.example', command: '/usr/local/bin/guard --check-hashes', settleSeconds: 5 },
} as const;

/** A second host that holds the roles a valid file needs. */
const orchestratorHost = {
  transport: 'local',
  worktreeRoot: '/srv/fleet/orchestrator',
  roles: ['orchestrator', 'lane-runner'],
  runner: { kind: 'opencode', port: 40000 },
};

function parsed(value: unknown) {
  const result = parseInstallation(value);
  if (!result.ok || !isFleetInstallationV2(result.installation)) {
    throw new Error(result.ok ? 'not a v2 file' : result.errors.join('; '));
  }
  return result.installation;
}

/** Parse, edit, write and parse again; the edited host as the written file holds it. */
function editThroughWriter(host: object, edit: HostDraft['host']): unknown {
  const file = {
    schemaVersion: 2,
    forge: { mode: 'none' },
    hosts: { 'lane-host': host, home: orchestratorHost },
  };
  const result = applyHostDraft(parsed(file), { name: 'lane-host', host: edit }, 'edit');
  if (!result.ok) {
    throw new Error(result.errors.join('; '));
  }
  const written = writeInstallationV2(parsed(result.candidate));
  parsed(JSON.parse(written));
  return (JSON.parse(written) as { hosts: Record<string, unknown> }).hosts['lane-host'];
}

/** A draft that changes the roles only; it carries what a draft must. */
function rolesOnly(runner: HostDraft['host']['runner']): HostDraft['host'] {
  return {
    transport: 'ssh',
    worktreeRoot: fullHost.worktreeRoot,
    roles: ['lane-runner', 'verifier'],
    runner,
  };
}

describe('applyHostDraft on an edit', () => {
  it('an edit keeps every field that the draft leaves out', () => {
    for (const runner of [fullOpencodeRunner, fullAgyRunner]) {
      const drafted =
        runner.kind === 'agy'
          ? ({ kind: 'agy', agyMode: 'full', port: 46000 } as const)
          : ({ kind: 'opencode', port: 46000 } as const);
      const host = { ...fullHost, runner };
      expect(editThroughWriter(host, rolesOnly(drafted))).toEqual({
        ...host,
        roles: ['lane-runner', 'verifier'],
      });
    }
  });

  it('a change of the runner kind drops only the fields of the old kind', () => {
    const toAgy = editThroughWriter(
      { ...fullHost, runner: fullOpencodeRunner },
      rolesOnly({ kind: 'agy', agyMode: 'edit-only', port: 46000 }),
    );
    const { kind: opencodeKind, projects, ...fromOpencode } = fullOpencodeRunner;
    expect([opencodeKind, projects]).toEqual(['opencode', ['alpha', 'beta']]);
    expect(fromOpencode).toMatchObject({ rank: expect.any(Number), availability: expect.any(String) });
    expect((toAgy as HostSection).runner).toEqual({
      ...fromOpencode,
      kind: 'agy',
      port: 46000,
      agyMode: 'edit-only',
    });
    const toOpencode = editThroughWriter(
      { ...fullHost, runner: fullAgyRunner },
      rolesOnly({ kind: 'opencode', port: 46000 }),
    );
    const { kind: agyKind, agyMode, agyAcknowledgement, guard, ...fromAgy } = fullAgyRunner;
    expect([agyKind, agyMode, agyAcknowledgement, guard].every((value) => value !== undefined)).toBe(true);
    expect((toOpencode as HostSection).runner).toEqual({ ...fromAgy, kind: 'opencode', port: 46000 });
  });

  it('a change of the agy mode drops the acknowledgement and keeps the other fields', () => {
    const edited = editThroughWriter(
      { ...fullHost, runner: fullAgyRunner },
      rolesOnly({ kind: 'agy', agyMode: 'edit-only', port: 46000 }),
    );
    const { agyAcknowledgement, ...rest } = fullAgyRunner;
    expect(agyAcknowledgement).toBeDefined();
    expect((edited as HostSection).runner).toEqual({ ...rest, agyMode: 'edit-only' });
  });

  it('a draft without a runner has none, and a local host drops the ssh fields', () => {
    const edited = editThroughWriter(
      { ...fullHost, runner: fullOpencodeRunner },
      { transport: 'local', worktreeRoot: '/srv/fleet/worktrees', roles: ['lane-runner'], runner: { kind: 'opencode', port: 46000 } },
    ) as HostSection;
    expect(edited.sshAlias).toBeUndefined();
    expect(edited.roleAliases).toBeUndefined();
    expect(edited.hostd).toBeUndefined();
    expect(edited.tmpDir).toBe('/srv/fleet/tmp');
    expect(edited.ciRunnerSlots).toEqual(fullHost.ciRunnerSlots);
    const verifier = editThroughWriter(
      { ...fullHost, roles: ['verifier'], roleAliases: { verifier: 'v-alias' }, runner: fullOpencodeRunner },
      { transport: 'ssh', worktreeRoot: '/srv/fleet/worktrees', roles: ['verifier'] },
    );
    expect(verifier).not.toHaveProperty('runner');
  });

  it('a drafted value wins over the present one', () => {
    const drafted = {
      transport: 'ssh',
      sshAlias: 'other.fleet.example',
      container: 'other-runner',
      roleAliases: { 'lane-runner': 'other-alias' },
      worktreeRoot: '/srv/other/worktrees',
      tmpDir: '/srv/other/tmp',
      roles: ['lane-runner'],
      runner: {
        kind: 'opencode',
        port: 47000,
        tunnelOffset: 1,
        authFile: '/etc/fleet/other.env',
        capabilities: { ...fullCommonRunner.capabilities, cpuAndMemoryLimited: false },
        maxLanes: 1,
        gateSlot: { path: '/usr/local/bin/gate-slot', slots: 2 },
        optional: false,
      },
    } as const;
    expect(editThroughWriter({ ...fullHost, runner: fullOpencodeRunner }, drafted)).toEqual({
      ...drafted,
      ciRunnerSlots: fullHost.ciRunnerSlots,
      hostd: fullHost.hostd,
      runner: { ...drafted.runner, rank: 7, availability: 'draining', projects: ['alpha', 'beta'] },
    });
  });

  it('a getter in the present host is not run', () => {
    let runs = 0;
    const getter = {
      enumerable: true,
      get: () => {
        runs += 1;
        return 'from-getter';
      },
    };
    const slot = Object.defineProperty({ name: 'ci-1' }, 'unit', getter);
    const host = Object.defineProperty(
      {
        ...fullHost,
        ciRunnerSlots: [slot],
        runner: Object.defineProperty({ ...fullOpencodeRunner }, 'authFile', getter),
      },
      'tmpDir',
      getter,
    );
    const result = applyHostDraft(
      { schemaVersion: 2, hosts: { 'lane-host': host } },
      { name: 'lane-host', host: rolesOnly({ kind: 'opencode', port: 46000 }) },
      'edit',
    );
    expect(runs).toBe(0);
    expect(result.ok).toBe(true);
    if (!result.ok) {
      return;
    }
    const edited = result.candidate.hosts['lane-host'];
    expect(edited).not.toHaveProperty('tmpDir');
    expect(edited).not.toHaveProperty('ciRunnerSlots');
    expect(edited.runner).not.toHaveProperty('authFile');
    expect(edited.runner?.rank).toBe(7);
  });
});
