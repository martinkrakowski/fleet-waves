import { describe, expect, it } from 'vitest';

import { parseInstallation } from '../parse.js';
import { canonicalMergePolicyJson, resolveMergePolicy } from '../policy.js';
import { positionedErrors } from '../positioned-errors.js';
import type { FleetInstallationV2, MergeRuleMode, MergeRuleName, PolicySection, ResolvedMergeDaemonPolicy } from '../types.js';
import { writeInstallationV2 } from '../write.js';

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
    { id: 'implementer', tool: 'opencode', model: 'example-provider/example-model', roles: ['implementer'], costClass: 'plan-quota' },
  ],
  chains: { implementer: [{ seatId: 'implementer' }] },
  policy: { forbiddenRoutes: [{ tool: 'example-tool', modelPattern: 'example-*' }] },
  shelf: { provider: 'local' },
  forge: { mode: 'github', owner: 'example-owner', repo: 'example-repo' },
  verification: { procedures: { gate: { command: 'yarn', args: ['test'] } } },
};

function fileWith(entry: unknown): Record<string, unknown> {
  return { ...validV2, policy: { ...validV2.policy, merge: { repos: { 'owner/repo': entry } } } };
}

function accepted(raw: unknown): FleetInstallationV2 {
  const parsed = parseInstallation(raw);
  if (!parsed.ok || parsed.installation.schemaVersion !== 2) {
    throw new Error(`expected a version 2 installation, got ${JSON.stringify(parsed)}`);
  }
  return parsed.installation as FleetInstallationV2;
}

function repositoryOf(installation: FleetInstallationV2): unknown {
  return installation.policy?.merge?.repos?.['owner/repo'];
}

function refusals(entry: unknown): readonly string[] {
  const parsed = parseInstallation(fileWith(entry));
  if (parsed.ok) {
    throw new Error('expected a refusal');
  }
  return parsed.errors;
}

function section(entry: unknown): PolicySection {
  return { merge: { repos: { 'owner/repo': entry } } } as unknown as PolicySection;
}

const daemon: ResolvedMergeDaemonPolicy = {
  intervalSeconds: 60,
  budgetSeconds: 45,
  settleSeconds: 20,
  chainRefresh: 'shadow',
  stallAfterMinutes: 30,
  autoResumeMax: 2,
};

const RULE_NAMES: readonly MergeRuleName[] = ['identity', 'size', 'description', 'docs', 'base-overlap', 'checks'];
const RULE_MODES: readonly MergeRuleMode[] = ['off', 'shadow', 'enforce'];
const MESSAGE_PATH = 'policy.merge.repos["owner/repo"].mergeRules';
const NAMES_MESSAGE = `${MESSAGE_PATH}: names must be among ${RULE_NAMES.join(', ')}`;
const INVALID = { outcome: 'invalid', reason: 'policy-merge-invalid' };

function resolveEntry(entry: unknown) {
  const read = resolveMergePolicy(section(entry));
  if (read.outcome !== 'resolved') {
    throw new Error(`expected resolved, got ${read.reason}`);
  }
  return read;
}

describe('policy.merge.repos mergeRules', () => {
  it('leaves the entry and the policy revision unchanged without the key', () => {
    const read = resolveEntry({ projectId: 'p' });
    expect(Object.hasOwn(read.repositories[0], 'mergeRules')).toBe(false);
    expect(canonicalMergePolicyJson({ repositories: read.repositories, daemon })).not.toContain('mergeRules');
    expect(read.policyRevision).toBe('a63d06362c6a');
  });

  it('carries a written setting as one more property, also an empty one', () => {
    const names = (entry: unknown) => Object.getOwnPropertyNames(resolveEntry(entry).repositories[0]).sort();
    const today = [
      'checksGraceMinutes', 'macosProcedure', 'maxAttempts', 'owner', 'projectId', 'repo', 'repositoryKey',
      'requiredContexts', 'shadow', 'unattended', 'updateBranch', 'veto',
    ];
    expect(names({ projectId: 'p' })).toEqual(today);
    // A reader that accepts only the names of today refuses each of these; the key is never dropped on its behalf.
    for (const mergeRules of [{}, { size: 'off' }, { size: 'enforce' }]) {
      expect(names({ projectId: 'p', mergeRules })).toEqual([...today, 'mergeRules'].sort());
    }
  });

  it('keeps the written rules and adds no others', () => {
    const expectKept = (mergeRules: Record<string, string>, order: readonly string[]): void => {
      const entry = { projectId: 'p', mergeRules };
      const installation = accepted(fileWith(entry));
      expect(repositoryOf(installation)).toEqual(entry);
      expect(repositoryOf(accepted(JSON.parse(writeInstallationV2(installation))))).toEqual(entry);
      const resolved = resolveEntry(entry).repositories[0].mergeRules;
      expect(resolved).toEqual(mergeRules);
      expect(Object.isFrozen(resolved)).toBe(true);
      expect(Object.keys(resolved ?? {})).toEqual(order);
    };

    expectKept({ checks: 'enforce', size: 'shadow', docs: 'off' }, ['size', 'docs', 'checks']);
    for (const name of RULE_NAMES) {
      for (const mode of RULE_MODES) {
        expectKept({ [name]: mode }, [name]);
      }
    }
  });

  it('changes the revision with a mode and not with the order of the names', () => {
    const a = resolveEntry({ projectId: 'p', mergeRules: { size: 'shadow', checks: 'off' } });
    const b = resolveEntry({ projectId: 'p', mergeRules: { checks: 'off', size: 'shadow' } });
    expect(a.policyRevision).toBe(b.policyRevision);

    const absent = resolveEntry({ projectId: 'p' });
    const empty = resolveEntry({ projectId: 'p', mergeRules: {} });
    const shadow = resolveEntry({ projectId: 'p', mergeRules: { size: 'shadow', checks: 'off' } });
    const enforce = resolveEntry({ projectId: 'p', mergeRules: { size: 'enforce', checks: 'off' } });
    const revisions = [absent.policyRevision, empty.policyRevision, shadow.policyRevision, enforce.policyRevision];
    expect(new Set(revisions).size).toBe(4);

    const canonical = canonicalMergePolicyJson({ repositories: shadow.repositories, daemon });
    expect(canonical).toContain('"maxAttempts":9,"mergeRules":{"checks":"off","size":"shadow"},"projectId":"p"');
  });

  it('refuses an unknown rule or mode without repeating it', () => {
    const nameCases: Array<{ name: string; entry: Record<string, unknown> }> = [
      { name: 'strange', entry: { projectId: 'p', mergeRules: { strange: 'off' } } },
      { name: 'Size', entry: { projectId: 'p', mergeRules: { Size: 'off' } } },
      {
        name: '__proto__',
        entry: JSON.parse('{"projectId":"p","mergeRules":{"__proto__":"off"}}') as Record<string, unknown>,
      },
      { name: 'constructor', entry: { projectId: 'p', mergeRules: { constructor: 'off' } } },
      { name: 'prototype', entry: { projectId: 'p', mergeRules: { prototype: 'off' } } },
    ];
    for (const { name, entry } of nameCases) {
      expect(refusals(entry), name).toEqual([NAMES_MESSAGE]);
      expect(resolveMergePolicy(section(entry)), name).toEqual(INVALID);
    }

    for (const mode of ['live', 'on', 'OFF', '', 1, true, null, {}, ['off']]) {
      const entry = { projectId: 'p', mergeRules: { size: mode } };
      expect(refusals(entry), JSON.stringify(mode)).toEqual([`${MESSAGE_PATH}.size: must be one of off, shadow, enforce`]);
      expect(resolveMergePolicy(section(entry)), JSON.stringify(mode)).toEqual(INVALID);
    }
  });

  it('names the place and the rule in the answer without names from the file', () => {
    const answers = (mergeRules: unknown) => {
      const raw = fileWith({ projectId: 'p', mergeRules });
      return positionedErrors(raw, refusals({ projectId: 'p', mergeRules }));
    };
    expect(answers({ strange: 'off', size: 'live' })).toEqual([
      'policy.merge.repos[0].mergeRules: names must be among identity, size, description, docs, base-overlap, checks',
      'policy.merge.repos[0].mergeRules.size: must be one of off, shadow, enforce',
    ]);
    expect(answers([])).toEqual(['policy.merge.repos[0].mergeRules: must be an object']);
  });

  it('refuses a setting that is not an object', () => {
    for (const mergeRules of [null, 'text', 1, true, [], ['size']]) {
      const entry = { projectId: 'p', mergeRules };
      expect(refusals(entry), JSON.stringify(mergeRules)).toEqual([`${MESSAGE_PATH}: must be an object`]);
      expect(resolveMergePolicy(section(entry)), JSON.stringify(mergeRules)).toEqual(INVALID);
    }
    const arrayLike = { projectId: 'p', mergeRules: { length: 1, 0: 'size' } };
    expect(refusals(arrayLike)).toEqual([NAMES_MESSAGE]);
    expect(resolveMergePolicy(section(arrayLike))).toEqual(INVALID);
  });

  it('refuses the whole setting for one bad rule', () => {
    const entry = { projectId: 'p', mergeRules: { size: 'shadow', checks: 'maybe' } };
    expect(refusals(entry)).toEqual([`${MESSAGE_PATH}.checks: must be one of off, shadow, enforce`]);
    expect(resolveMergePolicy(section(entry))).toEqual(INVALID);
  });

  it('accepts an empty setting', () => {
    const entry = { projectId: 'p', mergeRules: {} };
    expect(repositoryOf(accepted(fileWith(entry)))).toEqual(entry);
    expect(resolveEntry(entry).repositories[0].mergeRules).toEqual({});
  });

  it('never runs a getter', () => {
    let runs = 0;
    const withGetter = (holder: Record<string, unknown>, key: string, value: unknown) =>
      Object.defineProperty(holder, key, {
        enumerable: true,
        get: () => {
          runs += 1;
          return value;
        },
      });

    const key = withGetter({ projectId: 'p' }, 'mergeRules', { size: 'shadow' });
    expect(refusals(key)).toEqual([`${MESSAGE_PATH}: must be an object`]);
    expect(resolveMergePolicy(section(key))).toEqual(INVALID);

    const rule = { projectId: 'p', mergeRules: withGetter({}, 'size', 'shadow') };
    expect(refusals(rule)).toEqual([`${MESSAGE_PATH}.size: must be one of off, shadow, enforce`]);
    expect(resolveMergePolicy(section(rule))).toEqual(INVALID);
    expect(runs).toBe(0);
  });
});
