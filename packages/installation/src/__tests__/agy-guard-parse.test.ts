import { describe, expect, it } from 'vitest';

import { parseInstallation } from '../parse.js';

/** A minimal valid v2 file with an agy lane-runner host (edit-only). */
const validV2 = {
  schemaVersion: 2,
  hosts: {
    'lane-host': {
      transport: 'local',
      worktreeRoot: '/srv/fleet/worktrees',
      roles: ['orchestrator', 'lane-runner'],
      runner: {
        kind: 'agy',
        agyMode: 'edit-only',
        port: 46000,
        capabilities: {
          networkEgressRestricted: true,
          cpuAndMemoryLimited: true,
          processTreeTermination: true,
          filesystemScope: 'scoped-worktree',
        },
        maxLanes: 1,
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

const withRunner = (runner: Record<string, unknown>) => ({
  ...validV2,
  hosts: {
    ...validV2.hosts,
    'lane-host': {
      ...validV2.hosts['lane-host'],
      runner: { ...validV2.hosts['lane-host'].runner, ...runner },
    },
  },
});

const withGuard = (guard: unknown) => withRunner({ guard });

const GOOD_COMMAND = 'scripts/agy-lanes-host.sh --check-hashes';
const GUARD = 'hosts.lane-host.runner.guard';

function failure(input: unknown): readonly string[] {
  const result = parseInstallation(input);
  expect(result.ok).toBe(false);
  return result.ok ? [] : result.errors;
}

describe('parseInstallation runner.guard', () => {
  it('accepts an agy runner guard with sshAlias, command, and optional settleSeconds', () => {
    const settled = parseInstallation(
      withGuard({ sshAlias: 'guard-host', command: GOOD_COMMAND, settleSeconds: 20 }),
    );
    expect(settled.ok).toBe(true);
    if (settled.ok) {
      const runner = settled.installation.hosts?.['lane-host']?.runner;
      expect(runner?.kind).toBe('agy');
      expect(runner?.kind === 'agy' ? runner.guard : undefined).toEqual({
        sshAlias: 'guard-host',
        command: GOOD_COMMAND,
        settleSeconds: 20,
      });
    }

    const plain = parseInstallation(withGuard({ sshAlias: 'guard-host', command: GOOD_COMMAND }));
    expect(plain.ok).toBe(true);
    if (plain.ok) {
      const runner = plain.installation.hosts?.['lane-host']?.runner;
      const guard = runner?.kind === 'agy' ? runner.guard : undefined;
      expect(guard).toEqual({ sshAlias: 'guard-host', command: GOOD_COMMAND });
      expect(guard !== undefined && 'settleSeconds' in guard).toBe(false);
    }

    const absent = parseInstallation(validV2);
    expect(absent.ok).toBe(true);
    if (absent.ok) {
      const runner = absent.installation.hosts?.['lane-host']?.runner;
      expect(runner !== undefined && 'guard' in runner).toBe(false);
    }
  });

  it('refuses an unknown key inside runner.guard', () => {
    expect(
      failure(withGuard({ sshAlias: 'guard-host', command: GOOD_COMMAND, secretExtra: 'abc123' })),
    ).toEqual([`${GUARD}: unknown key`]);
  });

  it('refuses a symbol key inside runner.guard', () => {
    const guard: Record<string | symbol, unknown> = {
      sshAlias: 'guard-host',
      command: GOOD_COMMAND,
    };
    guard[Symbol('extra')] = 'x';
    expect(failure(withGuard(guard as Record<string, unknown>))).toEqual([`${GUARD}: unknown key`]);
  });

  it('refuses control characters and newlines in the guard alias or command', () => {
    const badAliases = ['', ' ', '-bad', 'a b', 'a\nb', 'a\tb', 'a/b', 'a\u0000b', 'a'.repeat(65)];
    for (const sshAlias of badAliases) {
      const errors = failure(withGuard({ sshAlias, command: GOOD_COMMAND }));
      expect(errors).toEqual([`${GUARD}.sshAlias: must be an ssh alias`]);
      if (sshAlias.trim() !== '') {
        expect(errors.join('')).not.toContain(sshAlias);
      }
    }
    const badCommands = [
      '',
      '   ',
      ' scripts/x.sh --check-hashes',
      'scripts/x.sh --check-hashes ',
      'scripts/x.sh --check-hashes\n',
      'scripts/x.sh\n--check-hashes',
      'scripts/x.sh --check-hashes\u0000',
      'scripts/x.sh\u007f --check-hashes',
      `${'a'.repeat(513 - ' --check-hashes'.length)} --check-hashes`,
      'scripts/x.sh --other',
      'scripts/x.sh --check-hashes; id',
      '$(id) --check-hashes',
    ];
    for (const command of badCommands) {
      const errors = failure(withGuard({ sshAlias: 'guard-host', command }));
      expect(errors).toEqual([`${GUARD}.command: must be one single-line command`]);
      if (command.trim() !== '') {
        expect(errors.join('')).not.toContain(command);
      }
    }
    const longest = `${'a'.repeat(512 - ' --check-hashes'.length)} --check-hashes`;
    expect(longest).toHaveLength(512);
    expect(parseInstallation(withGuard({ sshAlias: 'guard-host', command: longest })).ok).toBe(true);
  });

  it('refuses runner.guard on an opencode runner', () => {
    const errors = failure({
      ...validV2,
      hosts: {
        'lane-host': {
          ...validV2.hosts['lane-host'],
          runner: {
            kind: 'opencode',
            port: 46000,
            capabilities: validV2.hosts['lane-host'].runner.capabilities,
            guard: { sshAlias: 'guard-host', command: GOOD_COMMAND },
          },
        },
      },
    });
    expect(errors).toContain('hosts.lane-host.runner: unknown key');
  });

  it('refuses a non-string guard field and a throwing getter', () => {
    for (const guard of [null, [], 'x', 5]) {
      expect(failure(withGuard(guard))).toEqual([`${GUARD}: must be an object`]);
    }
    expect(failure(withGuard({ command: GOOD_COMMAND }))).toEqual([`${GUARD}.sshAlias: required`]);
    expect(failure(withGuard({ sshAlias: 'guard-host' }))).toEqual([`${GUARD}.command: required`]);
    expect(failure(withGuard({ sshAlias: 5, command: GOOD_COMMAND }))).toEqual([
      `${GUARD}.sshAlias: must be a string`,
    ]);
    expect(failure(withGuard({ sshAlias: 'guard-host', command: 5 }))).toEqual([
      `${GUARD}.command: must be a string`,
    ]);

    const getterMessage = 'getter-secret-message';
    const throwingGuard = withRunner({});
    Object.defineProperty(throwingGuard.hosts['lane-host'].runner, 'guard', {
      enumerable: true,
      get(): unknown {
        throw new Error(getterMessage);
      },
    });
    const guardErrors = failure(throwingGuard);
    expect(guardErrors).toEqual([`${GUARD}: must be an object`]);
    expect(guardErrors.join('')).not.toContain(getterMessage);

    const throwingField = {
      sshAlias: 'guard-host',
      get command(): unknown {
        throw new Error(getterMessage);
      },
    };
    const fieldErrors = failure(withGuard(throwingField));
    expect(fieldErrors).toEqual([`${GUARD}.command: must be a string`]);
    expect(fieldErrors.join('')).not.toContain(getterMessage);

    for (const settleSeconds of [1.5, -1, 3601, '20']) {
      expect(
        failure(withGuard({ sshAlias: 'guard-host', command: GOOD_COMMAND, settleSeconds })),
      ).toEqual([`${GUARD}.settleSeconds: must be an integer from 0 to 3600`]);
    }
    for (const settleSeconds of [0, 3600]) {
      expect(
        parseInstallation(
          withGuard({ sshAlias: 'guard-host', command: GOOD_COMMAND, settleSeconds }),
        ).ok,
      ).toBe(true);
    }
  });
});
