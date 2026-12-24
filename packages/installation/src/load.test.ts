import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { checkInstallationModel, loadInstallation } from './load.js';
import { parseInstallation } from './parse.js';
import type { FleetInstallation } from './types.js';

describe('loadInstallation hardening', () => {
  let tempDir: string;

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), 'fleet-test-'));
  });

  afterEach(() => {
    rmSync(tempDir, { recursive: true, force: true });
  });

  describe('Part A4: OCM_REMOTE_PORT must match ^\\d+$ before Number()', () => {
    it('accepts valid decimal integer ports', () => {
      const result = loadInstallation({
        env: { OCM_REMOTE_PORT: '8080' },
        cwd: tempDir,
      });
      expect(result.status).toBe('absent');
      if (result.status === 'absent') {
        expect(result.installation.runner?.remotePort).toBe(8080);
      }
    });

    it('rejects hexadecimal representation "0x50"', () => {
      const result = loadInstallation({
        env: { OCM_REMOTE_PORT: '0x50' },
        cwd: tempDir,
      });
      expect(result.status).toBe('invalid');
      if (result.status === 'invalid') {
        expect(result.errors).toEqual(['runner.remotePort: must be an integer 1..65535']);
      }
    });

    it('rejects scientific notation "1e3"', () => {
      const result = loadInstallation({
        env: { OCM_REMOTE_PORT: '1e3' },
        cwd: tempDir,
      });
      expect(result.status).toBe('invalid');
      if (result.status === 'invalid') {
        expect(result.errors).toEqual(['runner.remotePort: must be an integer 1..65535']);
      }
    });

    it('rejects non-digit strings such as negative numbers or floats', () => {
      const negativeResult = loadInstallation({
        env: { OCM_REMOTE_PORT: '-8080' },
        cwd: tempDir,
      });
      expect(negativeResult.status).toBe('invalid');
      if (negativeResult.status === 'invalid') {
        expect(negativeResult.errors).toEqual(['runner.remotePort: must be an integer 1..65535']);
      }

      const floatResult = loadInstallation({
        env: { OCM_REMOTE_PORT: '80.5' },
        cwd: tempDir,
      });
      expect(floatResult.status).toBe('invalid');
      if (floatResult.status === 'invalid') {
        expect(floatResult.errors).toEqual(['runner.remotePort: must be an integer 1..65535']);
      }

      const explicitPlusResult = loadInstallation({
        env: { OCM_REMOTE_PORT: '+8080' },
        cwd: tempDir,
      });
      expect(explicitPlusResult.status).toBe('invalid');
      if (explicitPlusResult.status === 'invalid') {
        expect(explicitPlusResult.errors).toEqual(['runner.remotePort: must be an integer 1..65535']);
      }
    });

    it('rejects port 0 and ports above 65535', () => {
      const zeroResult = loadInstallation({
        env: { OCM_REMOTE_PORT: '0' },
        cwd: tempDir,
      });
      expect(zeroResult.status).toBe('invalid');

      const overflowResult = loadInstallation({
        env: { OCM_REMOTE_PORT: '65536' },
        cwd: tempDir,
      });
      expect(overflowResult.status).toBe('invalid');
    });
  });

  describe('loadInstallation with files', () => {
    it('returns absent when installation file does not exist', () => {
      const result = loadInstallation({
        file: 'non-existent.json',
        cwd: tempDir,
      });
      expect(result.status).toBe('absent');
      if (result.status === 'absent') {
        expect(result.installation.schemaVersion).toBe(1);
      }
    });

    it('returns invalid without leaking secret sentinel key when unknown key is present', () => {
      const filePath = join(tempDir, 'fleet.json');
      writeFileSync(
        filePath,
        JSON.stringify({
          schemaVersion: 1,
          TOP_SECRET_UNKNOWN_KEY: 'secret-token-12345',
        }),
      );

      const result = loadInstallation({
        file: filePath,
        cwd: tempDir,
      });

      expect(result.status).toBe('invalid');
      if (result.status === 'invalid') {
        expect(result.file).toBe(filePath);
        expect(result.errors).toEqual(['installation: unknown key']);
        expect(result.errors[0]).not.toContain('TOP_SECRET_UNKNOWN_KEY');
      }
    });

    it('returns loaded and applies environment overrides correctly', () => {
      const filePath = join(tempDir, 'fleet.json');
      writeFileSync(
        filePath,
        JSON.stringify({
          schemaVersion: 1,
          runner: {
            agent: 'file-agent',
            model: 'file-model',
          },
        }),
      );

      const result = loadInstallation({
        file: filePath,
        env: {
          FLEET_RUNNER_MODEL: 'override-model',
          FLEET_WORKTREE_SSH_HOST: 'ssh.internal',
        },
        cwd: tempDir,
      });

      expect(result.status).toBe('loaded');
      if (result.status === 'loaded') {
        expect(result.installation.runner?.agent).toBe('file-agent');
        expect(result.installation.runner?.model).toBe('override-model');
        expect(result.installation.worktree?.sshHost).toBe('ssh.internal');
        expect(result.model.hosts['ssh.internal']).toEqual({
          transport: 'ssh',
          sshAlias: 'ssh.internal',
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
        });
        expect(result.model.seats).toEqual([
          {
            id: 'implementer',
            tool: 'opencode',
            model: 'override-model',
            agent: 'file-agent',
            roles: ['implementer'],
          },
        ]);
        expect(result.warnings).toEqual([]);
      }
    });
  });
});

/** More items than one call can take as arguments. */
const MANY = 200_000;

describe('very many errors', () => {
  let tempDir: string;

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), 'fleet-test-'));
  });

  afterEach(() => {
    rmSync(tempDir, { recursive: true, force: true });
  });

  function load(change: (file: { policy: Record<string, unknown>; seats: object[] }) => void, extra?: () => string[]) {
    const example = new URL('../../../installation.example/single-machine/fleet.json', import.meta.url);
    const content = JSON.parse(readFileSync(example, 'utf8'));
    change(content);
    const file = join(tempDir, 'fleet.json');
    writeFileSync(file, JSON.stringify(content));
    return loadInstallation({ file, env: {}, ...(extra ? { validatePolicy: extra } : {}) });
  }

  it('refuses a file where every seat matches every forbidden route', () => {
    const result = load((file) => {
      file.policy.forbiddenRoutes = Array.from({ length: 100 }, () => ({ tool: 'a', modelPattern: '*' }));
      file.seats.push(
        ...Array.from({ length: 2500 }, (_, at) => ({
          id: `s${at}`,
          tool: 'a',
          model: 'm',
          roles: ['reviewer'],
          costClass: 'paid',
        })),
      );
    });
    expect(result.status).toBe('invalid');
    if (result.status === 'invalid') {
      expect(result.errors).toHaveLength(250_000);
      expect(result.errors[0]).toBe('policy.forbiddenRoutes[0]: seat "s0" matches the forbidden route (m)');
      expect(result.errors.at(-1)).toBe(
        'policy.forbiddenRoutes[99]: seat "s2499" matches the forbidden route (m)',
      );
    }
  }, 60_000);

  it('keeps every error of the caller rules, after its own and in order', () => {
    const own = Array.from({ length: MANY }, (_, at) => `rule ${at}`);
    const result = load((file) => (file.policy.perLaneCostCeiling = 1), () => own);
    expect(result).toMatchObject({ status: 'invalid' });
    if (result.status === 'invalid') {
      expect(result.errors).toEqual(own);
    }
  });

  it('keeps every prepare error of a model that was not parsed', () => {
    const repos = Object.fromEntries(
      Array.from({ length: MANY }, (_, at) => [`owner/r${at}`, { prepare: [] }]),
    );
    const installation = { schemaVersion: 2, hosts: {}, policy: { merge: { repos } } };
    const { errors } = checkInstallationModel(installation as unknown as FleetInstallation);
    expect(errors.filter((error) => error.startsWith('policy.merge.repos'))).toHaveLength(MANY);
  });

  it('keeps every error of one policy block', () => {
    const telemetry = Object.fromEntries(Array.from({ length: MANY }, (_, at) => [`k${at}`, 1]));
    const parsed = parseInstallation({ schemaVersion: 2, hosts: {}, policy: { telemetry } });
    expect(parsed.ok).toBe(false);
    if (!parsed.ok) {
      expect(parsed.errors.filter((error) => error === 'policy.telemetry: unknown key')).toHaveLength(MANY);
    }
  });
});
