import { describe, expect, it } from 'vitest';

import { parseInstallation } from '../parse.js';

const THIRTY_TWO_BYTE_KEY = Buffer.alloc(32, 1).toString('base64');

const fullInstallation = {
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
    ownerPublicKey: THIRTY_TWO_BYTE_KEY,
  },
  shelf: {
    baseUrl: 'https://shelf.example',
    keyFile: '/home/operator/.config/fleet/shelf-key',
  },
};

describe('parseInstallation', () => {
  it('accepts a valid full installation', () => {
    const result = parseInstallation(fullInstallation);
    expect(result).toEqual({ ok: true, installation: fullInstallation });
  });

  it('accepts a minimal installation with only the schema version', () => {
    const result = parseInstallation({ schemaVersion: 1 });
    expect(result).toEqual({ ok: true, installation: { schemaVersion: 1 } });
  });

  it('rejects a value that is not an object', () => {
    for (const value of ['nope', 42, null, [1], []]) {
      const result = parseInstallation(value);
      expect(result).toEqual({ ok: false, errors: ['installation: must be an object'] });
    }
  });

  it('requires schemaVersion', () => {
    const result = parseInstallation({ runner: { agent: 'a', model: 'm' } });
    expect(result).toEqual({ ok: false, errors: ['schemaVersion: required'] });
  });

  it('requires schemaVersion to be 1 or 2', () => {
    for (const version of [0, 3, 1.5, '1', '2', null]) {
      const result = parseInstallation({ schemaVersion: version });
      expect(result).toEqual({ ok: false, errors: ['schemaVersion: must be 1 or 2'] });
    }
  });

  it('rejects an unknown top-level key', () => {
    const result = parseInstallation({ schemaVersion: 1, oops: true });
    expect(result).toEqual({ ok: false, errors: ['installation: unknown key'] });
    if (!result.ok) {
      expect(result.errors.join(' ').includes('oops')).toBe(false);
    }
  });

  it('rejects an unknown nested key inside waves', () => {
    const result = parseInstallation({
      schemaVersion: 1,
      waves: {
        baseUrl: 'https://waves.example',
        tokenFile: '/home/operator/.config/fleet/waves-token',
        token: 'never-echo',
      },
    });
    expect(result).toEqual({ ok: false, errors: ['waves: unknown key'] });
    if (!result.ok) {
      expect(result.errors.join(' ').includes('token')).toBe(false);
    }
  });

  it('rejects a section that is not an object', () => {
    const result = parseInstallation({ schemaVersion: 1, runner: 'nope' });
    expect(result).toEqual({ ok: false, errors: ['runner: must be an object'] });
  });

  it('requires agent and model when the file has a runner section', () => {
    const result = parseInstallation({ schemaVersion: 1, runner: {} });
    expect(result).toEqual({
      ok: false,
      errors: ['runner.agent: required', 'runner.model: required'],
    });
  });

  it('rejects a string that is empty after trim', () => {
    const result = parseInstallation({ schemaVersion: 1, runner: { agent: '   ', model: 'm' } });
    expect(result).toEqual({
      ok: false,
      errors: ['runner.agent: must be a non-empty string'],
    });
  });

  it('rejects a remotePort outside 1..65535', () => {
    for (const remotePort of [70000, 0, -1, 8080.5, '8080', null]) {
      const result = parseInstallation({
        schemaVersion: 1,
        runner: { agent: 'a', model: 'm', remotePort },
      });
      expect(result).toEqual({
        ok: false,
        errors: ['runner.remotePort: must be an integer 1..65535'],
      });
    }
  });

  it('rejects a fallbackChain that is not an array', () => {
    const result = parseInstallation({
      schemaVersion: 1,
      runner: { agent: 'a', model: 'm', fallbackChain: 'nope' },
    });
    expect(result).toEqual({ ok: false, errors: ['runner.fallbackChain: must be an array'] });
  });

  it('collects all errors across fallback seats', () => {
    const result = parseInstallation({
      schemaVersion: 1,
      runner: {
        agent: 'a',
        model: 'm',
        fallbackChain: [{ model: 'm' }, 'nope', { agent: 'a' }],
      },
    });
    expect(result).toEqual({
      ok: false,
      errors: [
        'runner.fallbackChain[0].agent: required',
        'runner.fallbackChain[1]: must be an object',
        'runner.fallbackChain[2].model: required',
      ],
    });
  });

  it('requires worktree.sshHost when the section is present', () => {
    const result = parseInstallation({ schemaVersion: 1, worktree: {} });
    expect(result).toEqual({ ok: false, errors: ['worktree.sshHost: required'] });
  });

  it('requires verification.procedures when the section is present', () => {
    const result = parseInstallation({ schemaVersion: 1, verification: {} });
    expect(result).toEqual({
      ok: false,
      errors: ['verification.procedures: required'],
    });
  });

  it('rejects a procedure name outside the allowed pattern', () => {
    const result = parseInstallation({
      schemaVersion: 1,
      verification: { procedures: { 'Bad_Name': { command: 'yarn' } } },
    });
    expect(result).toEqual({
      ok: false,
      errors: ['verification.procedures: invalid procedure name'],
    });
    if (!result.ok) {
      expect(result.errors.join(' ').includes('Bad_Name')).toBe(false);
    }
  });

  it('rejects procedure args that are not an array of non-empty strings', () => {
    const result = parseInstallation({
      schemaVersion: 1,
      verification: {
        procedures: {
          gate: { command: 'yarn', args: 'nope' },
          lint: { command: 'yarn', args: ['ok', '   '] },
        },
      },
    });
    expect(result).toEqual({
      ok: false,
      errors: [
        'verification.procedures.gate.args: must be an array',
        'verification.procedures.lint.args[1]: must be a non-empty string',
      ],
    });
  });

  it('rejects an ownerPublicKey that is not base64 of exactly 32 bytes', () => {
    const thirtyOneBytes = Buffer.alloc(31, 1).toString('base64');
    for (const ownerPublicKey of [thirtyOneBytes, 'not base64!', '', 'AAAA']) {
      const result = parseInstallation({
        schemaVersion: 1,
        waves: {
          baseUrl: 'https://waves.example',
          tokenFile: '/home/operator/.config/fleet/waves-token',
          ownerPublicKey,
        },
      });
      expect(result).toEqual({
        ok: false,
        errors: ['waves.ownerPublicKey: must be base64 of exactly 32 bytes'],
      });
    }
  });

  it('collects every error across sections', () => {
    const result = parseInstallation({
      schemaVersion: 3,
      runner: { agent: '  ', model: 'm' },
      waves: { baseUrl: 'http://waves.example', tokenFile: 'relative/token' },
      shelf: { baseUrl: 'https://shelf.example' },
    });
    expect(result).toEqual({
      ok: false,
      errors: [
        'schemaVersion: must be 1 or 2',
        'runner.agent: must be a non-empty string',
        'waves.baseUrl: must be an https URL',
        'waves.tokenFile: must be an absolute path',
        'shelf.keyFile: required',
      ],
    });
  });

  it('refuses .. segments, NUL bytes, and newlines in absolute path fields', () => {
    const refused = [
      '/home/operator/../etc/passwd',
      '/srv/fleet/..',
      '/srv/fl\u0000eet',
      '/srv/fl\neet',
      '/srv/fl\reet',
    ];
    for (const path of refused) {
      const result = parseInstallation({
        schemaVersion: 2,
        hosts: {
          here: {
            transport: 'local',
            worktreeRoot: path,
            roles: ['orchestrator', 'lane-runner'],
            runner: { kind: 'opencode', port: 46000 },
          },
        },
        forge: { mode: 'none' },
        waves: { baseUrl: 'https://waves.example', tokenFile: path },
      });
      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.errors).toContain('hosts.here.worktreeRoot: must be an absolute path');
        expect(result.errors).toContain('waves.tokenFile: must be an absolute path');
        expect(result.errors.join(' ').includes(path)).toBe(false);
      }
    }
  });

  it('accepts surrounding whitespace and two dots inside a segment name', () => {
    const result = parseInstallation({
      schemaVersion: 1,
      waves: { baseUrl: 'https://waves.example', tokenFile: ' /srv/..fleet/to..ken\n' },
    });
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.installation.waves?.tokenFile).toBe('/srv/..fleet/to..ken');
    }
  });

  it('refuses a .. segment in stateDir', () => {
    for (const stateDir of ['/srv/fleet/../state', '/srv/fleet/..']) {
      const result = parseInstallation({
        schemaVersion: 2,
        stateDir,
        hosts: {
          here: {
            transport: 'local',
            worktreeRoot: '/srv/fleet/worktrees',
            roles: ['orchestrator', 'lane-runner'],
            runner: { kind: 'opencode', port: 46000 },
          },
        },
        forge: { mode: 'none' },
      });
      expect(result).toEqual({ ok: false, errors: ['stateDir: must be an absolute path'] });
    }
  });

  it('never echoes an offending value in an error', () => {
    const sentinel = 'SENTINEL-never-echo-me';
    const result = parseInstallation({
      schemaVersion: 1,
      runner: { agent: 'a', model: 'm', remotePort: 0, host: sentinel },
      waves: {
        baseUrl: `http://${sentinel}.example`,
        tokenFile: sentinel,
        ownerPublicKey: sentinel,
      },
    });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.errors).toEqual([
        'runner.remotePort: must be an integer 1..65535',
        'waves.baseUrl: must be an https URL',
        'waves.tokenFile: must be an absolute path',
        'waves.ownerPublicKey: must be base64 of exactly 32 bytes',
      ]);
      for (const error of result.errors) {
        expect(error.includes(sentinel)).toBe(false);
      }
    }
  });
});

describe('parseInstallation policy.conductor.escalationSeat (R7a)', () => {
  const v2Base = {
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
      { id: 'implementer', tool: 'opencode', model: 'example-provider/implementer-model', roles: ['implementer'], costClass: 'plan-quota' },
      { id: 'reviewer', tool: 'opencode', model: 'example-provider/reviewer-model', roles: ['reviewer'], costClass: 'plan-quota' },
      { id: 'chain-reviewer', tool: 'opencode', model: 'example-provider/chain-model', roles: ['implementer'], costClass: 'plan-quota' },
      { id: 'high-risk', tool: 'opencode', model: 'example-provider/high-risk-model', roles: ['implementer'], costClass: 'plan-quota' },
      { id: 'escalation', tool: 'opencode', model: 'example-provider/escalation-model', roles: ['implementer'], costClass: 'plan-quota' },
      { id: 'escalation-twin', tool: 'opencode', model: 'example-provider/reviewer-model', roles: ['implementer'], costClass: 'plan-quota' },
      { id: 'role-reviewer', tool: 'opencode', model: 'example-provider/role-model', roles: ['reviewer'], costClass: 'plan-quota' },
      { id: 'role-high-risk', tool: 'opencode', model: 'example-provider/role-high-risk-model', roles: ['high-risk-reviewer'], costClass: 'plan-quota' },
      { id: 'role-twin', tool: 'opencode', model: 'example-provider/role-model', roles: ['implementer'], costClass: 'plan-quota' },
      { id: 'role-high-risk-twin', tool: 'opencode', model: 'example-provider/role-high-risk-model', roles: ['implementer'], costClass: 'plan-quota' },
      { id: 'chain-twin', tool: 'opencode', model: 'example-provider/chain-model', roles: ['implementer'], costClass: 'plan-quota' },
      { id: 'high-risk-twin', tool: 'opencode', model: 'example-provider/high-risk-model', roles: ['implementer'], costClass: 'plan-quota' },
      { id: 'reviewer-case-twin', tool: 'opencode', model: 'EXAMPLE-PROVIDER/REVIEWER-MODEL', roles: ['implementer'], costClass: 'plan-quota' },
      { id: 'reviewer-space-twin', tool: 'opencode', model: ' example-provider/reviewer-model ', roles: ['implementer'], costClass: 'plan-quota' },
    ],
    chains: {
      implementer: [{ seatId: 'implementer' }],
      fix: [{ seatId: 'implementer' }, { seatId: 'escalation' }, { seatId: 'escalation-twin' }, ...[
        'reviewer', 'chain-reviewer', 'chain-twin', 'high-risk', 'high-risk-twin', 'role-reviewer', 'role-twin',
        'role-high-risk', 'role-high-risk-twin', 'reviewer-case-twin', 'reviewer-space-twin',
      ].map((seatId) => ({ seatId }))],
      reviewer: [{ seatId: 'reviewer' }, { seatId: 'chain-reviewer' }],
      'high-risk-reviewer': [{ seatId: 'high-risk' }],
    },
    shelf: { provider: 'local' },
    forge: { mode: 'github', owner: 'example-owner', repo: 'example-repo' },
    verification: { procedures: { gate: { command: 'yarn', args: ['test'] } } },
  };

  function withConductor(conductor: Record<string, unknown>): unknown {
    return { ...v2Base, policy: { conductor: { enabled: true, ...conductor } } };
  }

  function errorsOf(value: unknown): readonly string[] {
    const result = parseInstallation(value);
    if (result.ok) {
      throw new Error('the value must be refused');
    }
    return result.errors;
  }

  function conductorOf(value: unknown): Record<string, unknown> | undefined {
    const result = parseInstallation(value);
    if (!result.ok) {
      throw new Error(`the fixture must parse: ${result.errors.join('; ')}`);
    }
    return (result.installation as { policy?: { conductor?: Record<string, unknown> } }).policy?.conductor;
  }

  it('accepts a conductor policy without an escalationSeat key and leaves the key unset', () => {
    const conductor = conductorOf(withConductor({}));
    expect(conductor).toEqual({ enabled: true });
    expect(Object.hasOwn(conductor ?? {}, 'escalationSeat')).toBe(false);
  });

  it('accepts a valid escalationSeat naming a seat whose model differs from every reviewer seat and keeps it', () => {
    expect(conductorOf(withConductor({ escalationSeat: 'escalation' }))).toEqual({
      enabled: true,
      escalationSeat: 'escalation',
    });
    // The implementer seat is not a reviewer either, so it is a legitimate escalation seat.
    expect(conductorOf(withConductor({ escalationSeat: 'implementer' }))?.escalationSeat).toBe('implementer');
  });

  it('refuses policy.conductor.escalationSeat when invalid, unknown seat id, or equal to a reviewer model', () => {
    const notIdentifier = ['policy.conductor.escalationSeat: must be a non-empty seat identifier'];
    for (const escalationSeat of [7, true, null, '', ' ', 'two words', ' escalation', 'x'.repeat(129), ['escalation'], {}]) {
      expect(errorsOf(withConductor({ escalationSeat }))).toEqual(notIdentifier);
    }
    // A secret-shaped value is refused without echoing it.
    const secretShaped = ['ghp', 'a'.repeat(24)].join('_');
    const secretErrors = errorsOf(withConductor({ escalationSeat: secretShaped }));
    expect(secretErrors).toEqual(['policy.conductor.escalationSeat: refused']);
    expect(secretErrors.join('\n').includes(secretShaped)).toBe(false);

    // A well-formed id that names no seat, and the same id on an installation without seats.
    expect(errorsOf(withConductor({ escalationSeat: 'no-such-seat' }))).toEqual([
      'policy.conductor.escalationSeat: unknown-escalation-seat',
    ]);
    const withoutSeats = Object.fromEntries(Object.entries(v2Base).filter(([key]) => key !== 'seats' && key !== 'chains'));
    expect(errorsOf({ ...withoutSeats, policy: { conductor: { enabled: true, escalationSeat: 'escalation' } } })).toEqual([
      'policy.conductor.escalationSeat: unknown-escalation-seat',
    ]);

    // The seat's model equals a reviewer model: a reviewer seat itself, a seat sharing the model of
    // a reviewer-role seat (in no chain), and seats sharing the model of a seat listed only in a reviewer chain.
    const equalsReviewer = ['policy.conductor.escalationSeat: escalation-seat-equals-reviewer'];
    for (const escalationSeat of [
      'reviewer', 'escalation-twin', 'chain-reviewer', 'chain-twin', 'high-risk', 'high-risk-twin',
      'role-reviewer', 'role-twin', 'role-high-risk', 'role-high-risk-twin',
      'reviewer-case-twin', 'reviewer-space-twin',
    ]) {
      expect(errorsOf(withConductor({ escalationSeat }))).toEqual(equalsReviewer);
    }
  });

  it('refuses an escalationSeat that is not a member of chains.fix, and accepts one that is', () => {
    const notInFixChain = ['policy.conductor.escalationSeat: escalation-seat-not-in-fix-chain'];
    // A declared, non-reviewer seat outside the fix chain, and an installation with no fix chain at all.
    const base = v2Base as unknown as { chains: Record<string, unknown> };
    const outside = {
      ...v2Base,
      chains: { ...base.chains, fix: [{ seatId: 'implementer' }] },
      policy: { conductor: { enabled: true, escalationSeat: 'escalation' } },
    };
    expect(errorsOf(outside)).toEqual(notInFixChain);
    const withoutFix = Object.fromEntries(Object.entries(base.chains).filter(([key]) => key !== 'fix'));
    expect(errorsOf({ ...v2Base, chains: withoutFix, policy: { conductor: { enabled: true, escalationSeat: 'escalation' } } })).toEqual(notInFixChain);
    // A member of chains.fix is accepted.
    expect(conductorOf(withConductor({ escalationSeat: 'escalation' }))?.escalationSeat).toBe('escalation');
    // A reviewer-model seat is still refused as such, even when it is in the fix chain.
    expect(errorsOf(withConductor({ escalationSeat: 'reviewer' }))).toEqual([
      'policy.conductor.escalationSeat: escalation-seat-equals-reviewer',
    ]);
  });

  it('never echoes an unknown or invalid escalationSeat value in an error', () => {
    const sentinel = 'SENTINEL-never-echo-me';
    for (const escalationSeat of [sentinel, `${sentinel} two words`]) {
      const errors = errorsOf(withConductor({ escalationSeat }));
      expect(errors).toHaveLength(1);
      expect(errors[0]?.includes(sentinel)).toBe(false);
    }
  });
});
