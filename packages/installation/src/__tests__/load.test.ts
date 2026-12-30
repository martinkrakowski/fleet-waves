import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, describe, expect, it } from 'vitest';

import { loadInstallation, resolveInstallationFile, withoutOwnerKey } from '../load.js';
import { V1_SHELF_IGNORED_WARNING } from '../model.js';
import type { FleetInstallationModel } from '../types.js';

const tempDirectories: string[] = [];

function makeTempDirectory(): string {
  const directory = mkdtempSync(join(tmpdir(), 'fleet-installation-'));
  tempDirectories.push(directory);
  return directory;
}

function writeInstallationFile(directory: string, content: string): string {
  const file = join(directory, 'fleet.json');
  writeFileSync(file, content);
  return file;
}

afterAll(() => {
  for (const directory of tempDirectories) {
    rmSync(directory, { recursive: true, force: true });
  }
});

const fullFileConfiguration = {
  schemaVersion: 1,
  runner: {
    agent: 'runner-agent',
    model: 'runner-model',
    variant: 'runner-variant',
    remotePort: 46000,
    host: 'lane-host.example',
    ocmRunBin: '/home/operator/.config/fleet/ocm-run',
    fallbackChain: [{ agent: 'fallback-agent', model: 'fallback-model' }],
  },
  worktree: { sshHost: 'lane-host.example' },
  verification: {
    sshHost: 'verify-host.example',
    procedures: {
      'unit-gate': { command: 'yarn', args: ['test'] },
      lint: { command: 'yarn', args: ['lint'] },
    },
  },
  forge: { owner: 'example-owner', repo: 'example-repo' },
  reviewer: { agent: 'reviewer-agent', model: 'reviewer-model', variant: 'reviewer-variant' },
  waves: {
    baseUrl: 'https://waves.example',
    tokenFile: '/home/operator/.config/fleet/waves-token',
    caFile: '/home/operator/.config/fleet/waves-ca.pem',
    ownerPublicKey: Buffer.alloc(32, 1).toString('base64'),
  },
  shelf: {
    baseUrl: 'https://shelf.example',
    keyFile: '/home/operator/.config/fleet/shelf-key',
  },
};

const fullFileMappedModel: FleetInstallationModel = {
  schemaVersion: 2,
  hosts: {
    'lane-host.example': {
      transport: 'ssh',
      sshAlias: 'lane-host.example',
      roles: ['lane-runner'],
      runner: {
        kind: 'opencode',
        port: 46000,
        capabilities: {
          source: 'legacy-asserted',
          filesystemScope: 'scoped-worktree',
          networkEgressRestricted: true,
          cpuAndMemoryLimited: true,
          processTreeTermination: true,
        },
      },
    },
    'verify-host.example': {
      transport: 'ssh',
      sshAlias: 'verify-host.example',
      roles: ['verifier'],
    },
  },
  tools: ['opencode'],
  seats: [
    {
      id: 'implementer',
      tool: 'opencode',
      model: 'runner-model',
      variant: 'runner-variant',
      agent: 'runner-agent',
      roles: ['implementer'],
    },
    {
      id: 'implementer-fallback-1',
      tool: 'opencode',
      model: 'fallback-model',
      agent: 'fallback-agent',
      roles: ['implementer'],
    },
    {
      id: 'reviewer',
      tool: 'opencode',
      model: 'reviewer-model',
      variant: 'reviewer-variant',
      agent: 'reviewer-agent',
      roles: ['reviewer'],
    },
  ],
  chains: {
    implementer: [{ seatId: 'implementer' }, { seatId: 'implementer-fallback-1' }],
    reviewer: [{ seatId: 'reviewer' }],
  },
  forge: { mode: 'github', owner: 'example-owner', repo: 'example-repo' },
  verification: {
    procedures: {
      'unit-gate': { command: 'yarn', args: ['test'] },
      lint: { command: 'yarn', args: ['lint'] },
    },
  },
  waves: fullFileConfiguration.waves,
};

const trackedV1ExampleMappedModel: FleetInstallationModel = {
  schemaVersion: 2,
  hosts: {
    'lane-host.example': {
      transport: 'ssh',
      sshAlias: 'lane-host.example',
      roles: ['lane-runner'],
      runner: {
        kind: 'opencode',
        port: 46000,
        capabilities: {
          source: 'legacy-asserted',
          filesystemScope: 'scoped-worktree',
          networkEgressRestricted: true,
          cpuAndMemoryLimited: true,
          processTreeTermination: true,
        },
      },
    },
    'verify-host.example': {
      transport: 'ssh',
      sshAlias: 'verify-host.example',
      roles: ['verifier'],
    },
  },
  tools: ['opencode'],
  seats: [
    {
      id: 'implementer',
      tool: 'opencode',
      model: 'example-provider/glm-5.3',
      variant: 'example-variant',
      agent: 'example-agent',
      roles: ['implementer'],
    },
    {
      id: 'implementer-fallback-1',
      tool: 'opencode',
      model: 'example-provider/glm-5.3-flash',
      variant: 'example-variant',
      agent: 'example-agent',
      roles: ['implementer'],
    },
    {
      id: 'reviewer',
      tool: 'opencode',
      model: 'example-provider/grok-4.7',
      variant: 'example-variant',
      agent: 'example-agent',
      roles: ['reviewer'],
    },
  ],
  chains: {
    implementer: [{ seatId: 'implementer' }, { seatId: 'implementer-fallback-1' }],
    reviewer: [{ seatId: 'reviewer' }],
  },
  forge: { mode: 'github', owner: 'example-owner', repo: 'example-repo' },
  verification: {
    procedures: {
      'example-gate': { command: 'fleet-verify-example', args: ['--gate'] },
      'example-review': { command: 'fleet-verify-example', args: ['--review'] },
    },
  },
  waves: {
    baseUrl: 'https://waves.example',
    tokenFile: '/home/operator/.config/fleet/waves-token',
    caFile: '/home/operator/.config/fleet/waves-ca.pem',
    ownerPublicKey: 'CxIZICcuNTxDSlFYX2ZtdHuCiZCXnqWss7rByM/W3eQ=',
  },
};

describe('loadInstallation', () => {
  it('reports absent when the installation file is missing', () => {
    const directory = makeTempDirectory();
    const result = loadInstallation({ file: join(directory, 'fleet.json'), env: {} });
    expect(result).toEqual({
      status: 'absent',
      installation: { schemaVersion: 1 },
      model: { schemaVersion: 2, hosts: {} },
      warnings: [],
    });
  });

  it('defaults to <cwd>/installation/fleet.json', () => {
    const directory = makeTempDirectory();
    const missing = loadInstallation({ cwd: directory, env: {} });
    expect(missing).toEqual({
      status: 'absent',
      installation: { schemaVersion: 1 },
      model: { schemaVersion: 2, hosts: {} },
      warnings: [],
    });

    mkdirSync(join(directory, 'installation'));
    const file = writeInstallationFile(
      join(directory, 'installation'),
      JSON.stringify({ schemaVersion: 1 }),
    );
    const found = loadInstallation({ cwd: directory, env: {} });
    expect(found).toEqual({
      status: 'loaded',
      file,
      installation: { schemaVersion: 1 },
      model: { schemaVersion: 2, hosts: {} },
      warnings: [],
    });
  });

  it('resolves the file from FLEET_INSTALLATION_FILE', () => {
    const directory = makeTempDirectory();
    const file = writeInstallationFile(directory, JSON.stringify({ schemaVersion: 1 }));
    const result = loadInstallation({
      cwd: makeTempDirectory(),
      env: { FLEET_INSTALLATION_FILE: file },
    });
    expect(result).toEqual({
      status: 'loaded',
      file,
      installation: { schemaVersion: 1 },
      model: { schemaVersion: 2, hosts: {} },
      warnings: [],
    });
  });

  it('ignores a blank FLEET_INSTALLATION_FILE value', () => {
    const directory = makeTempDirectory();
    const result = loadInstallation({ cwd: directory, env: { FLEET_INSTALLATION_FILE: '   ' } });
    expect(result).toEqual({
      status: 'absent',
      installation: { schemaVersion: 1 },
      model: { schemaVersion: 2, hosts: {} },
      warnings: [],
    });
  });

  it('the configured root supplies the installation file', () => {
    const root = makeTempDirectory();
    const file = writeInstallationFile(root, JSON.stringify({ schemaVersion: 1 }));
    const cwd = makeTempDirectory();
    // The default place also exists, so the test proves the root wins, not
    // that the default place is empty.
    mkdirSync(join(cwd, 'installation'));
    writeInstallationFile(join(cwd, 'installation'), JSON.stringify({ schemaVersion: 2, hosts: {} }));
    const result = loadInstallation({ cwd, env: { FLEET_CONFIG_ROOT: root } });
    expect(result).toEqual({
      status: 'loaded',
      file,
      installation: { schemaVersion: 1 },
      model: { schemaVersion: 2, hosts: {} },
      warnings: [],
    });
  });

  it('an explicit installation file wins over the config root', () => {
    const root = makeTempDirectory();
    writeInstallationFile(root, JSON.stringify({ schemaVersion: 2, hosts: {} }));
    const explicitDirectory = makeTempDirectory();
    const file = writeInstallationFile(explicitDirectory, JSON.stringify({ schemaVersion: 1 }));
    const result = loadInstallation({
      file,
      env: { FLEET_CONFIG_ROOT: root },
    });
    expect(result).toEqual({
      status: 'loaded',
      file,
      installation: { schemaVersion: 1 },
      model: { schemaVersion: 2, hosts: {} },
      warnings: [],
    });
  });

  it('an explicit installation file in the environment wins over the config root', () => {
    const root = makeTempDirectory();
    writeInstallationFile(root, JSON.stringify({ schemaVersion: 2, hosts: {} }));
    const environmentDirectory = makeTempDirectory();
    const file = writeInstallationFile(environmentDirectory, JSON.stringify({ schemaVersion: 1 }));
    const result = loadInstallation({
      cwd: makeTempDirectory(),
      env: { FLEET_CONFIG_ROOT: root, FLEET_INSTALLATION_FILE: file },
    });
    expect(result).toEqual({
      status: 'loaded',
      file,
      installation: { schemaVersion: 1 },
      model: { schemaVersion: 2, hosts: {} },
      warnings: [],
    });
  });

  it('without the variable the default path is unchanged', () => {
    const directory = makeTempDirectory();
    mkdirSync(join(directory, 'installation'));
    const file = writeInstallationFile(
      join(directory, 'installation'),
      JSON.stringify({ schemaVersion: 1 }),
    );
    const result = loadInstallation({ cwd: directory, env: {} });
    expect(result).toEqual({
      status: 'loaded',
      file,
      installation: { schemaVersion: 1 },
      model: { schemaVersion: 2, hosts: {} },
      warnings: [],
    });
  });

  it('an invalid config root is refused without falling back', () => {
    const cwd = makeTempDirectory();
    // The default place exists, so a fall back would load it and fail the
    // assertion below.
    mkdirSync(join(cwd, 'installation'));
    writeInstallationFile(join(cwd, 'installation'), JSON.stringify({ schemaVersion: 1 }));
    for (const invalidRoot of [
      'relative/root',
      '/has/../dots',
      `/${'a'.repeat(4100)}`,
      '/ctrl\u0007char',
      '/tmp/root\n',
      '/tmp/\u0085root',
      '/tmp/\u0000root',
    ]) {
      const result = loadInstallation({ cwd, env: { FLEET_CONFIG_ROOT: invalidRoot } });
      expect(result).toEqual({
        status: 'invalid',
        file: 'FLEET_CONFIG_ROOT',
        errors: [
          'FLEET_CONFIG_ROOT: must be an absolute path no longer than 4096 characters',
        ],
      });
    }
  });

  it('a config root holding a C1 control character is refused without reading its file', () => {
    const parent = makeTempDirectory();
    // The root holds a C1 control character (NEL) and a readable installation
    // file, so a loader that accepted it would answer loaded, not invalid.
    const root = join(parent, 'root\u0085name');
    mkdirSync(root);
    writeInstallationFile(root, JSON.stringify({ schemaVersion: 1 }));
    const result = loadInstallation({ cwd: parent, env: { FLEET_CONFIG_ROOT: root } });
    expect(result).toEqual({
      status: 'invalid',
      file: 'FLEET_CONFIG_ROOT',
      errors: [
        'FLEET_CONFIG_ROOT: must be an absolute path no longer than 4096 characters',
      ],
    });
  });

  it('an empty config root is ignored', () => {
    const directory = makeTempDirectory();
    mkdirSync(join(directory, 'installation'));
    const file = writeInstallationFile(
      join(directory, 'installation'),
      JSON.stringify({ schemaVersion: 1 }),
    );
    const result = loadInstallation({ cwd: directory, env: { FLEET_CONFIG_ROOT: '' } });
    expect(result).toEqual({
      status: 'loaded',
      file,
      installation: { schemaVersion: 1 },
      model: { schemaVersion: 2, hosts: {} },
      warnings: [],
    });
  });

  it('resolving the file under an invalid config root throws the fixed message', () => {
    expect(() =>
      resolveInstallationFile(undefined, { FLEET_CONFIG_ROOT: 'relative/root' }, makeTempDirectory()),
    ).toThrow('FLEET_CONFIG_ROOT: must be an absolute path no longer than 4096 characters');
    expect(() =>
      resolveInstallationFile(undefined, { FLEET_CONFIG_ROOT: '/a/../b' }, makeTempDirectory()),
    ).toThrow('FLEET_CONFIG_ROOT: must be an absolute path no longer than 4096 characters');
    expect(() =>
      resolveInstallationFile(undefined, { FLEET_CONFIG_ROOT: '/tmp/\u0085root' }, makeTempDirectory()),
    ).toThrow('FLEET_CONFIG_ROOT: must be an absolute path no longer than 4096 characters');
    expect(() =>
      resolveInstallationFile(undefined, { FLEET_CONFIG_ROOT: '/tmp/\u0000root' }, makeTempDirectory()),
    ).toThrow('FLEET_CONFIG_ROOT: must be an absolute path no longer than 4096 characters');
  });

  it('an explicit installation file wins even when the config root is invalid', () => {
    const directory = makeTempDirectory();
    mkdirSync(join(directory, 'installation'));
    writeInstallationFile(
      join(directory, 'installation'),
      JSON.stringify({ schemaVersion: 2, hosts: {} }),
    );
    const explicitFile = writeInstallationFile(directory, JSON.stringify({ schemaVersion: 1 }));
    const environmentDirectory = makeTempDirectory();
    const environmentFile = writeInstallationFile(
      environmentDirectory,
      JSON.stringify({ schemaVersion: 1 }),
    );
    const expected = {
      status: 'loaded',
      file: environmentFile,
      installation: { schemaVersion: 1 },
      model: { schemaVersion: 2, hosts: {} },
      warnings: [],
    };
    for (const invalidRoot of ['relative/root', '/tmp/\u0000root']) {
      expect(resolveInstallationFile(explicitFile, { FLEET_CONFIG_ROOT: invalidRoot }, directory)).toBe(
        explicitFile,
      );
      expect(
        loadInstallation({ file: explicitFile, cwd: directory, env: { FLEET_CONFIG_ROOT: invalidRoot } }),
      ).toEqual({ ...expected, file: explicitFile });
      const env: Record<string, string | undefined> = {
        FLEET_CONFIG_ROOT: invalidRoot,
        FLEET_INSTALLATION_FILE: environmentFile,
      };
      expect(resolveInstallationFile(undefined, env, directory)).toBe(environmentFile);
      expect(loadInstallation({ cwd: directory, env })).toEqual(expected);
    }
  });

  it('a config root of 4096 characters is accepted and 4097 characters is refused', () => {
    const root4096 = `/${'a'.repeat(4095)}`;
    const root4097 = `/${'a'.repeat(4096)}`;
    const expectedFile = join(root4096, 'fleet.json');
    const error = 'FLEET_CONFIG_ROOT: must be an absolute path no longer than 4096 characters';
    const cwd = makeTempDirectory();
    expect(resolveInstallationFile(undefined, { FLEET_CONFIG_ROOT: root4096 }, cwd)).toBe(expectedFile);
    expect(() => resolveInstallationFile(undefined, { FLEET_CONFIG_ROOT: root4097 }, cwd)).toThrow(
      error,
    );

    const requested: string[] = [];
    const open = (path: string): number => {
      requested.push(path);
      throw Object.assign(new Error('ENOENT: no such file or directory'), { code: 'ENOENT' });
    };
    expect(loadInstallation({ cwd, env: { FLEET_CONFIG_ROOT: root4096 }, seam: { open } })).toEqual({
      status: 'absent',
      installation: { schemaVersion: 1 },
      model: { schemaVersion: 2, hosts: {} },
      warnings: [],
    });
    expect(requested).toEqual([expectedFile]);

    requested.length = 0;
    expect(loadInstallation({ cwd, env: { FLEET_CONFIG_ROOT: root4097 }, seam: { open } })).toEqual({
      status: 'invalid',
      file: 'FLEET_CONFIG_ROOT',
      errors: [error],
    });
    expect(requested).toEqual([]);
  });

  it('a whitespace-only config root is ignored', () => {
    for (const blank of ['   ', '\t  ']) {
      const directory = makeTempDirectory();
      mkdirSync(join(directory, 'installation'));
      const file = writeInstallationFile(
        join(directory, 'installation'),
        JSON.stringify({ schemaVersion: 1 }),
      );
      expect(resolveInstallationFile(undefined, { FLEET_CONFIG_ROOT: blank }, directory)).toBe(file);
      expect(loadInstallation({ cwd: directory, env: { FLEET_CONFIG_ROOT: blank } })).toEqual({
        status: 'loaded',
        file,
        installation: { schemaVersion: 1 },
        model: { schemaVersion: 2, hosts: {} },
        warnings: [],
      });
    }
  });

  it('loads a valid full file', () => {
    const directory = makeTempDirectory();
    const file = writeInstallationFile(
      directory,
      JSON.stringify(fullFileConfiguration, null, 2),
    );
    const result = loadInstallation({ file, env: {} });
    expect(result).toEqual({
      status: 'loaded',
      file,
      installation: fullFileConfiguration,
      model: fullFileMappedModel,
      warnings: [V1_SHELF_IGNORED_WARNING],
    });
  });

  it('loads a file with an invalid policy.daemon.chainRefresh mode and reports a warning naming the key and code, never the value', () => {
    const directory = makeTempDirectory();
    const installation = {
      schemaVersion: 2,
      hosts: {
        local: {
          transport: 'local',
          worktreeRoot: '/srv/fleet/worktrees',
          roles: ['orchestrator', 'lane-runner'],
          runner: { kind: 'opencode', port: 46000 },
        },
      },
      forge: { mode: 'none' },
      policy: { daemon: { chainRefresh: 'livee' } },
    };
    const file = writeInstallationFile(directory, `${JSON.stringify(installation, null, 2)}\n`);
    const result = loadInstallation({ file, env: {} });
    expect(result.status).toBe('loaded');
    if (result.status !== 'loaded') {
      return;
    }
    expect(result.warnings).toEqual(['policy.daemon.chainRefresh: chain-refresh-mode-invalid']);
    expect(result.warnings.join(' ')).not.toContain('livee');
    // The raw value round-trips untouched so the operator sees and fixes it.
    expect(result.installation.policy?.daemon).toMatchObject({ chainRefresh: 'livee' });
    expect(result.model.policy?.daemon).toMatchObject({ chainRefresh: 'livee' });
  });

  it('PT1a: loads a file with a bad policy.daemon.stallAfterMinutes and reports a warning naming the key and code, never the value', () => {
    const directory = makeTempDirectory();
    const installation = {
      schemaVersion: 2,
      hosts: {
        local: {
          transport: 'local',
          worktreeRoot: '/srv/fleet/worktrees',
          roles: ['orchestrator', 'lane-runner'],
          runner: { kind: 'opencode', port: 46000 },
        },
      },
      forge: { mode: 'none' },
      policy: { daemon: { stallAfterMinutes: 99999 } },
    };
    const file = writeInstallationFile(directory, `${JSON.stringify(installation, null, 2)}\n`);
    const result = loadInstallation({ file, env: {} });
    expect(result.status).toBe('loaded');
    if (result.status !== 'loaded') {
      return;
    }
    expect(result.warnings).toEqual(['policy.daemon.stallAfterMinutes: stall-after-minutes-invalid']);
    expect(result.warnings.join(' ')).not.toContain('99999');
    expect(result.installation.policy?.daemon).toMatchObject({ stallAfterMinutes: 99999 });
  });

  it('PT1b1: loads a file with a bad policy.daemon.autoResumeMax and reports a warning naming the key and code, never the value', () => {
    const directory = makeTempDirectory();
    const installation = {
      schemaVersion: 2,
      hosts: {
        local: {
          transport: 'local',
          worktreeRoot: '/srv/fleet/worktrees',
          roles: ['orchestrator', 'lane-runner'],
          runner: { kind: 'opencode', port: 46000 },
        },
      },
      forge: { mode: 'none' },
      policy: { daemon: { autoResumeMax: 99 } },
    };
    const file = writeInstallationFile(directory, `${JSON.stringify(installation, null, 2)}\n`);
    const result = loadInstallation({ file, env: {} });
    expect(result.status).toBe('loaded');
    if (result.status !== 'loaded') {
      return;
    }
    expect(result.warnings).toEqual(['policy.daemon.autoResumeMax: auto-resume-max-invalid']);
    expect(result.warnings.join(' ')).not.toContain('99');
    expect(result.installation.policy?.daemon).toMatchObject({ autoResumeMax: 99 });
  });

  it('reports invalid JSON without echoing the file content', () => {
    const directory = makeTempDirectory();
    const file = writeInstallationFile(directory, '{ "schemaVersion": 1, "runner": SENTINEL');
    const result = loadInstallation({ file, env: {} });
    expect(result.status).toBe('invalid');
    if (result.status === 'invalid') {
      expect(result.file).toBe(file);
      expect(result.errors).toEqual([`${file}: invalid JSON`]);
      expect(result.errors.join(' ').includes('SENTINEL')).toBe(false);
    }
  });

  it('reports an unreadable file as invalid', () => {
    const directory = makeTempDirectory();
    const result = loadInstallation({ file: directory, env: {} });
    expect(result.status).toBe('invalid');
    if (result.status === 'invalid') {
      expect(result.errors).toEqual([`${directory}: unreadable`]);
    }
  });

  function mkfifoAvailable(): boolean {
    try {
      execFileSync('sh', ['-c', 'command -v mkfifo'], { stdio: 'ignore' });
      return true;
    } catch {
      return false;
    }
  }

  const HAS_MKFIFO = mkfifoAvailable();

  it('reports a real directory as invalid and unreadable, promptly', () => {
    // The real object and the seam make this fail when the regular-file check
    // is skipped: a directory must be refused before any read is attempted,
    // with main's `unreadable` label.
    const directory = makeTempDirectory();
    const file = join(directory, 'fleet-directory');
    mkdirSync(file);
    let readAttempted = false;
    const result = loadInstallation({
      file,
      env: {},
      seam: {
        readAll: () => {
          readAttempted = true;
          return '';
        },
      },
    });
    expect(readAttempted).toBe(false);
    expect(result.status).toBe('invalid');
    if (result.status === 'invalid') {
      expect(result.errors).toEqual([`${file}: unreadable`]);
    }
  }, 15_000);

  it('reports a real FIFO as invalid and unreadable, promptly, without blocking', (ctx) => {
    if (!HAS_MKFIFO) {
      ctx.skip();
    }
    const directory = makeTempDirectory();
    const file = join(directory, 'fleet-fifo');
    execFileSync('mkfifo', [file]);
    let readAttempted = false;
    const result = loadInstallation({
      file,
      env: {},
      seam: {
        readAll: () => {
          readAttempted = true;
          return '';
        },
      },
    });
    // A read of a real FIFO with no writer can block synchronously, which the
    // test timeout cannot interrupt; recording any read makes a skipped
    // regular-file check fail at once instead of hanging the worker.
    expect(readAttempted).toBe(false);
    expect(result.status).toBe('invalid');
    if (result.status === 'invalid') {
      expect(result.errors).toEqual([`${file}: unreadable`]);
    }
  }, 15_000);

  it('reports schema errors from the file as invalid', () => {
    const directory = makeTempDirectory();
    const file = writeInstallationFile(
      directory,
      JSON.stringify({
        schemaVersion: 1,
        waves: {
          baseUrl: 'https://waves.example',
          tokenFile: '/home/operator/.config/fleet/waves-token',
          token: 'never-echo',
        },
      }),
    );
    const result = loadInstallation({ file, env: {} });
    expect(result.status).toBe('invalid');
    if (result.status === 'invalid') {
      expect(result.errors).toEqual(['waves: unknown key']);
      expect(result.errors.join(' ').includes('token')).toBe(false);
    }
  });

  it('applies environment overrides after parsing the file', () => {
    const directory = makeTempDirectory();
    const file = writeInstallationFile(
      directory,
      JSON.stringify({
        schemaVersion: 1,
        runner: {
          agent: 'file-agent',
          model: 'file-model',
          host: 'file-runner.example',
        },
        worktree: { sshHost: 'file-worktree.example' },
      }),
    );
    const result = loadInstallation({
      file,
      env: {
        FLEET_RUNNER_AGENT: 'env-agent',
        OCM_REMOTE_PORT: '46000',
        OCM_HOST: 'env-runner.example',
        FLEET_WORKTREE_SSH_HOST: 'env-worktree.example',
      },
    });
    expect(result.status).toBe('loaded');
    if (result.status === 'loaded') {
      expect(result.installation.runner).toEqual({
        agent: 'env-agent',
        model: 'file-model',
        host: 'env-runner.example',
        remotePort: 46000,
      });
      expect(result.installation.worktree).toEqual({ sshHost: 'env-worktree.example' });
    }
  });

  it('ignores environment overrides that are empty after trim', () => {
    const directory = makeTempDirectory();
    const file = writeInstallationFile(
      directory,
      JSON.stringify({
        schemaVersion: 1,
        runner: { agent: 'file-agent', model: 'file-model' },
      }),
    );
    const result = loadInstallation({
      file,
      env: { FLEET_RUNNER_AGENT: '   ', OCM_REMOTE_PORT: '' },
    });
    expect(result.status).toBe('loaded');
    if (result.status === 'loaded') {
      expect(result.installation.runner).toEqual({ agent: 'file-agent', model: 'file-model' });
    }
  });

  it('rejects a bad OCM_REMOTE_PORT override without echoing its value', () => {
    const directory = makeTempDirectory();
    const file = writeInstallationFile(directory, JSON.stringify({ schemaVersion: 1 }));
    const result = loadInstallation({ file, env: { OCM_REMOTE_PORT: 'not-a-port' } });
    expect(result.status).toBe('invalid');
    if (result.status === 'invalid') {
      expect(result.errors).toEqual(['runner.remotePort: must be an integer 1..65535']);
      expect(result.errors.join(' ').includes('not-a-port')).toBe(false);
    }
  });

  it('accepts a valid OCM_REMOTE_PORT override on an absent file', () => {
    const directory = makeTempDirectory();
    const result = loadInstallation({
      file: join(directory, 'fleet.json'),
      env: {
        FLEET_RUNNER_AGENT: 'env-agent',
        FLEET_RUNNER_MODEL: 'env-model',
        OCM_REMOTE_PORT: '46001',
      },
    });
    expect(result).toEqual({
      status: 'absent',
      installation: {
        schemaVersion: 1,
        runner: { agent: 'env-agent', model: 'env-model', remotePort: 46001 },
      },
      model: {
        schemaVersion: 2,
        hosts: {
          local: {
            transport: 'local',
            roles: ['lane-runner'],
            runner: {
              kind: 'opencode',
              port: 46001,
              capabilities: {
                source: 'legacy-asserted',
                filesystemScope: 'scoped-worktree',
                networkEgressRestricted: true,
                cpuAndMemoryLimited: true,
                processTreeTermination: true,
              },
            },
          },
        },
        tools: ['opencode'],
        seats: [
          {
            id: 'implementer',
            tool: 'opencode',
            model: 'env-model',
            agent: 'env-agent',
            roles: ['implementer'],
          },
        ],
        chains: { implementer: [{ seatId: 'implementer' }] },
      },
      warnings: [],
    });
  });

  it('creates a partial runner from overrides, leaving agent and model absent', () => {
    const directory = makeTempDirectory();
    const result = loadInstallation({
      file: join(directory, 'fleet.json'),
      env: { FLEET_OCM_RUN_BIN: '/opt/fleet/ocm-run' },
    });
    expect(result).toEqual({
      status: 'absent',
      installation: {
        schemaVersion: 1,
        runner: { ocmRunBin: '/opt/fleet/ocm-run' },
      },
      model: {
        schemaVersion: 2,
        hosts: {
          local: {
            transport: 'local',
            roles: ['lane-runner'],
            runner: {
              kind: 'opencode',
              capabilities: {
                source: 'legacy-asserted',
                filesystemScope: 'scoped-worktree',
                networkEgressRestricted: true,
                cpuAndMemoryLimited: true,
                processTreeTermination: true,
              },
            },
          },
        },
      },
      warnings: [],
    });
  });

  it('accepts the tracked v1 installation example', () => {
    const example = fileURLToPath(
      new URL('../../../../installation.example/v1/fleet.json', import.meta.url),
    );
    const result = loadInstallation({ file: example, env: {} });
    expect(result.status).toBe('loaded');
    if (result.status === 'loaded') {
      expect(result.installation.schemaVersion).toBe(1);
      expect(result.installation.runner?.agent).toBe('example-agent');
      expect(result.installation.waves?.tokenFile).toBe(
        '/home/operator/.config/fleet/waves-token',
      );
      expect(result.model).toEqual(trackedV1ExampleMappedModel);
      expect(result.warnings).toEqual([V1_SHELF_IGNORED_WARNING]);
    }
  });

  it('accepts the tracked v2 single-machine example', () => {
    const example = fileURLToPath(
      new URL('../../../../installation.example/single-machine/fleet.json', import.meta.url),
    );
    const result = loadInstallation({ file: example, env: {} });
    expect(result.status).toBe('loaded');
    if (result.status === 'loaded') {
      expect(result.installation.schemaVersion).toBe(2);
      expect(result.model.schemaVersion).toBe(2);
      expect(result.warnings).toEqual([]);
      expect(result.model.hosts['this-machine']?.roles).toEqual([
        'orchestrator',
        'lane-runner',
        'verifier',
      ]);
      expect(result.model.hosts['this-machine']?.runner?.capabilities.source).toBe('declared');
      expect(result.model.hosts['this-machine']?.runner?.capabilities.filesystemScope).toBe(
        'inherited-directory',
      );
      expect(result.model.seats?.map((seat) => seat.id)).toEqual(['implementer', 'reviewer']);
      expect(result.model.forge).toEqual({ mode: 'none' });
      expect(result.model.shelf).toEqual({ provider: 'local' });
    }
  });

  it('accepts the tracked v2 multi-machine example', () => {
    const example = fileURLToPath(
      new URL('../../../../installation.example/multi-machine/fleet.json', import.meta.url),
    );
    const result = loadInstallation({ file: example, env: {} });
    expect(result.status).toBe('loaded');
    if (result.status === 'loaded') {
      expect(result.installation.schemaVersion).toBe(2);
      expect(result.model.schemaVersion).toBe(2);
      expect(result.warnings).toEqual([]);
      expect(Object.keys(result.model.hosts ?? {}).sort()).toEqual([
        'lane-host',
        'orchestrator-host',
        'verify-host',
      ]);
      expect(result.model.hosts['orchestrator-host']?.roles).toEqual(['orchestrator']);
      expect(result.model.hosts['orchestrator-host']?.transport).toBe('local');
      expect(result.model.hosts['lane-host']?.transport).toBe('ssh');
      expect(result.model.hosts['lane-host']?.runner?.capabilities.source).toBe('declared');
      expect(result.model.hosts['lane-host']?.runner?.capabilities.filesystemScope).toBe(
        'scoped-worktree',
      );
      expect(result.model.hosts['verify-host']?.roles).toEqual(['verifier']);
      expect(result.model.seats?.map((seat) => seat.id)).toEqual([
        'implementer',
        'implementer-fallback',
        'reviewer',
        'high-risk-reviewer',
      ]);
      expect(result.model.forge).toEqual({
        mode: 'github',
        owner: 'example-owner',
        repo: 'example-repo',
      });
      expect(result.model.shelf).toEqual({
        provider: 'git',
        repoDir: '/home/developer/example-shelf-repo',
        branch: 'example-shelf-branch',
        pathPrefix: 'keepers',
      });
    }
  });

  it('derives source "declared" for a v2 runner with a capabilities block', () => {
    const directory = makeTempDirectory();
    const file = writeInstallationFile(
      directory,
      JSON.stringify({
        schemaVersion: 2,
        forge: { mode: 'none' },
        hosts: {
          lane: {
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
            },
          },
        },
      }),
    );
    const result = loadInstallation({ file, env: {} });
    expect(result.status).toBe('loaded');
    if (result.status === 'loaded') {
      expect(result.model.hosts['lane']?.runner?.capabilities).toEqual({
        source: 'declared',
        filesystemScope: 'scoped-worktree',
        networkEgressRestricted: true,
        cpuAndMemoryLimited: true,
        processTreeTermination: true,
      });
      expect(result.warnings).toEqual([]);
    }
  });

  it('derives source "undeclared" with an unknown filesystem scope for a v2 runner without a capabilities block', () => {
    const directory = makeTempDirectory();
    const file = writeInstallationFile(
      directory,
      JSON.stringify({
        schemaVersion: 2,
        forge: { mode: 'none' },
        hosts: {
          lane: {
            transport: 'local',
            worktreeRoot: '/srv/fleet/worktrees',
            roles: ['orchestrator', 'lane-runner'],
            runner: { kind: 'opencode', port: 46000 },
          },
        },
      }),
    );
    const result = loadInstallation({ file, env: {} });
    expect(result.status).toBe('loaded');
    if (result.status === 'loaded') {
      expect(result.model.hosts['lane']?.runner?.capabilities).toEqual({
        source: 'undeclared',
        filesystemScope: 'unknown',
        networkEgressRestricted: null,
        cpuAndMemoryLimited: null,
        processTreeTermination: null,
      });
      expect(result.warnings).toEqual([]);
    }
  });
});

describe('withoutOwnerKey', () => {
  const OWNER_KEY = Buffer.alloc(32, 1).toString('base64');
  const HOSTILE_JSON =
    `{"schemaVersion": 1, "owner": {"publicKey": "${OWNER_KEY}"}, ` +
    '"__proto__": {"polluted": true}}';

  it('keeps __proto__ as an own key when copying without owner', () => {
    // `JSON.parse` keeps a `__proto__` key as an own data property.
    const parsed: unknown = JSON.parse(HOSTILE_JSON);

    const copy = withoutOwnerKey(parsed) as Record<string, unknown>;

    expect(Object.hasOwn(copy, '__proto__')).toBe(true);
    expect(Object.getPrototypeOf(copy)).toBeNull();
    expect(Object.getOwnPropertyDescriptor(copy, '__proto__')?.value).toEqual({
      polluted: true,
    });
    expect(Object.hasOwn(copy, 'owner')).toBe(false);
    expect(copy.schemaVersion).toBe(1);
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
  });

  it('refuses a file with an own __proto__ key without touching any prototype', () => {
    // The owner-trust pass copies the parsed file before it parses the owner
    // section: a file carrying an own `__proto__` key is refused as an
    // unknown key, and no prototype is touched on the way.
    const directory = makeTempDirectory();
    const file = writeInstallationFile(directory, HOSTILE_JSON);

    const result = loadInstallation({ file, env: {} });

    expect(result.status).toBe('invalid');
    if (result.status === 'invalid') {
      expect(result.errors).toContain('installation: unknown key');
    }
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
  });
});
