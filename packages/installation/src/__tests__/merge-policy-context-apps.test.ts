import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

import { parseInstallation } from '../parse.js';
import { canonicalMergePolicyJson, MERGE_POLICY_BOUNDS, readRequiredContextApps, resolveMergePolicy } from '../policy.js';
import type { RequiredContextAppsProblem, RequiredContextAppsRead } from '../policy.js';
import { positionedRule } from '../positioned-errors.js';
import type { PolicySection } from '../types.js';

/** The contexts a merge repository requires, and the names its map may hold. */
const CONTEXTS: readonly string[] = ['gate', 'build', 'premerge'];

/** The refusal the reader answers for a value. */
function expectProblem(
  value: unknown,
  problem: RequiredContextAppsProblem,
  contexts: readonly string[] = CONTEXTS,
): void {
  expect(readRequiredContextApps(value, contexts)).toEqual({ ok: false, problem });
}

/** The pairs the reader read, or a failure that names the answer it did not give. */
function entriesOf(result: RequiredContextAppsRead): readonly (readonly [string, string])[] {
  if (!result.ok) {
    throw new Error(`expected the pairs, got ${result.problem}`);
  }
  return result.entries;
}

/** A tracked installation file with one merge repository entry. */
function fileWithEntry(entry: Record<string, unknown>): Record<string, unknown> {
  const file = JSON.parse(
    readFileSync(new URL('../../../../installation.example/multi-machine/fleet.json', import.meta.url), 'utf8'),
  ) as Record<string, unknown>;
  const policy = file.policy as Record<string, unknown>;
  policy.merge = { repos: { 'owner/repo': entry } };
  return file;
}

/** A tracked installation file with one ordinary merge repository entry. */
function fileWithRepo(repo: Record<string, unknown>): Record<string, unknown> {
  return fileWithEntry({ projectId: 'p', ...repo });
}

/** The policy-only shape of one merge repository entry. */
function policyWithEntry(entry: Record<string, unknown>): PolicySection {
  return { merge: { repos: { 'owner/repo': entry } } } as unknown as PolicySection;
}

/** The parsed repository entry, when the file is valid. */
function parsedRepo(repo: Record<string, unknown>) {
  const parsed = parseInstallation(fileWithRepo(repo));
  if (!parsed.ok) {
    throw new Error(parsed.errors.join('; '));
  }
  return parsed.installation.policy?.merge?.repos?.['owner/repo'];
}

/** The resolved policy, when the repository is valid. */
function resolvedRepo(repo: Record<string, unknown>) {
  const resolved = resolveMergePolicy(policyWithEntry({ projectId: 'p', ...repo }));
  if (resolved.outcome !== 'resolved') {
    throw new Error(resolved.reason);
  }
  return resolved;
}

/** The parse and policy refusals of one invalid map, without echoing either value. */
function expectMapRefusal(
  repo: Record<string, unknown>,
  rule: string,
  rejected: readonly string[] = [],
  reason = 'policy-merge-invalid',
): void {
  const parsed = parseInstallation(fileWithRepo(repo));
  expect(parsed.ok).toBe(false);
  if (!parsed.ok) {
    expect(parsed.errors).toContain(`policy.merge.repos["owner/repo"].requiredContextApps: ${rule}`);
    for (const value of rejected) {
      if (value.length > 0) {
        expect(parsed.errors.join('\n')).not.toContain(value);
      }
    }
  }
  expect(resolveMergePolicy(policyWithEntry({ projectId: 'p', ...repo }))).toEqual({
    outcome: 'invalid', reason,
  });
}

describe('readRequiredContextApps', () => {
  it('answers the pairs of a valid map in the order they are written', () => {
    const result = readRequiredContextApps({ build: 'app-b', gate: 'app-g' }, CONTEXTS);
    expect(entriesOf(result)).toEqual([
      ['build', 'app-b'],
      ['gate', 'app-g'],
    ]);
    expect(Object.isFrozen(result.ok ? result.entries : undefined)).toBe(true);
    expect(Object.isFrozen(entriesOf(result)[0])).toBe(true);
  });

  it('answers the pairs of a map of one to sixteen entries', () => {
    expect(entriesOf(readRequiredContextApps({ gate: 'github-actions' }, CONTEXTS))).toEqual([
      ['gate', 'github-actions'],
    ]);
    const names = Array.from({ length: 16 }, (_, at) => `ctx-${at}`);
    const map = Object.fromEntries(names.map((name) => [name, 'github-actions']));
    expect(entriesOf(readRequiredContextApps(map, names))).toEqual(
      names.map((name) => [name, 'github-actions']),
    );
  });

  it('refuses a value that is not a plain object', () => {
    const arrayLike = Object.assign(Object.create(Array.prototype) as Record<string, unknown>, {
      0: 'gate',
      length: 1,
    });
    class Holder {
      gate = 'github-actions';
    }
    const values: readonly unknown[] = [undefined, null, [], arrayLike, 'gate', 7, true, new Proxy({}, {}), new Holder()];
    for (const value of values) {
      expectProblem(value, 'not-an-object');
    }
  });

  it('refuses a map of no entry and a map of seventeen entries', () => {
    expectProblem({}, 'entry-count');
    const seventeen = Object.fromEntries(
      Array.from({ length: 17 }, (_, at) => [`ctx-${at}`, 'github-actions']),
    );
    expectProblem(seventeen, 'entry-count');
  });

  it('refuses a key that is not plain data, and never runs a getter', () => {
    let runs = 0;
    const accessor = {
      enumerable: true,
      get: (): never => {
        runs += 1;
        throw new Error('the getter ran');
      },
    };
    expectProblem(Object.defineProperties({}, { gate: accessor }), 'not-plain-data');
    expect(runs).toBe(0);
    const hidden = Object.defineProperty({ gate: 'github-actions' }, 'gate', { enumerable: false });
    expectProblem(hidden, 'not-plain-data');
    expectProblem({ gate: 'github-actions', [Symbol('app')]: 'x' }, 'not-plain-data');
  });

  it('refuses a reserved name and a reserved app', () => {
    for (const reserved of ['__proto__', 'constructor', 'prototype']) {
      const named = Object.defineProperty({}, reserved, {
        value: 'github-actions',
        enumerable: true,
        writable: true,
        configurable: true,
      });
      expectProblem(named, 'reserved-key');
      expectProblem({ gate: reserved }, 'reserved-key');
    }
  });

  it('refuses a secret-shaped name and a secret-shaped app', () => {
    const secret = `ghp_${'a'.repeat(20)}`;
    expectProblem({ [secret]: 'github-actions' }, 'secret-shape');
    expectProblem({ gate: secret }, 'secret-shape');
  });

  it('refuses a secret shape that is out of bounds on its length first', () => {
    const secret = `ghp_${'a'.repeat(20)}`;
    expectProblem({ [`${secret}${'c'.repeat(64)}`]: 'github-actions' }, 'not-required');
    expectProblem({ gate: `${secret}${'c'.repeat(104)}` }, 'app-slug');
  });

  it('refuses the commit status premerge', () => {
    expectProblem({ premerge: 'github-actions' }, 'premerge');
  });

  it('refuses a name that is not required', () => {
    for (const name of ['lint', '', ' ', 'c'.repeat(65)]) {
      expectProblem({ [name]: 'github-actions' }, 'not-required');
    }
  });

  it('refuses an app that is no slug', () => {
    const apps: readonly unknown[] = ['', 'GitHub-Actions', 'github actions', '..', '-github-actions', 'a'.repeat(101), 7, null, undefined, {}, ['github-actions']];
    for (const app of apps) {
      expectProblem({ gate: app }, 'app-slug');
    }
  });

  it('accepts an app of the longest allowed slug and refuses one character more', () => {
    const longest = `a${'b'.repeat(99)}`;
    expect(MERGE_POLICY_BOUNDS.requiredContextAppSlugLength).toEqual({ min: 1, max: 100 });
    expect(entriesOf(readRequiredContextApps({ gate: longest }, CONTEXTS))).toEqual([
      ['gate', longest],
    ]);
    expectProblem({ gate: `a${'b'.repeat(100)}` }, 'app-slug');
  });
});

describe('requiredContextApps in the installation policy', () => {
  it('omits the key when it is absent and keeps the resolved entry and revision byte-identical', () => {
    const parsed = parsedRepo({});
    expect(parsed).toEqual({ projectId: 'p' });
    expect(Object.hasOwn(parsed ?? {}, 'requiredContextApps')).toBe(false);

    const resolved = resolvedRepo({});
    expect(Object.hasOwn(resolved.repositories[0], 'requiredContextApps')).toBe(false);
    expect(canonicalMergePolicyJson(resolved)).toBe(
      '{"daemon":{"budgetSeconds":45,"intervalSeconds":60,"settleSeconds":20},"merge":{"repos":{"owner/repo":{"checksGraceMinutes":30,"macosProcedure":null,"maxAttempts":9,"projectId":"p","requiredContexts":["gate","premerge"],"shadow":true,"unattended":false,"updateBranch":false,"veto":{"holdConfidence":0.8,"mode":"off"}}}}}',
    );
    expect(resolved.policyRevision).toBe('a63d06362c6a');
  });

  it('preserves a valid map, freezes the resolved map and sorts only the resolved keys', () => {
    const map = { gate: 'github-actions', build: 'app-b' };
    const parsed = parsedRepo({ requiredContexts: ['build', 'gate'], requiredContextApps: map });
    expect(parsed?.requiredContextApps).toEqual(map);
    expect(Object.keys(parsed?.requiredContextApps ?? {})).toEqual(['gate', 'build']);

    const resolved = resolvedRepo({ requiredContexts: ['build', 'gate'], requiredContextApps: map });
    const resolvedMap = resolved.repositories[0].requiredContextApps;
    if (resolvedMap === undefined) {
      throw new Error('the resolved repository must carry the map');
    }
    expect(resolvedMap).toEqual(map);
    expect(Object.isFrozen(resolvedMap)).toBe(true);
    expect(Object.getPrototypeOf(resolvedMap)).toBe(Object.prototype);
    expect(Object.keys(resolvedMap)).toEqual(['build', 'gate']);
    expect(resolved.policyRevision).not.toBe(resolvedRepo({}).policyRevision);

    const canonical = JSON.parse(canonicalMergePolicyJson(resolved)) as {
      readonly merge: { readonly repos: Record<string, Record<string, unknown>> };
    };
    expect(Object.keys(canonical.merge.repos['owner/repo'].requiredContextApps as object)).toEqual([
      'build',
      'gate',
    ]);
  });

  it('accepts a partial map, resolves it against the written contexts and changes the revision', () => {
    const partial = parsedRepo({
      requiredContexts: ['gate', 'build', 'premerge'], requiredContextApps: { gate: 'github-actions' },
    });
    expect(partial?.requiredContextApps).toEqual({ gate: 'github-actions' });
    const resolved = resolvedRepo({
      requiredContexts: ['gate', 'build', 'premerge'], requiredContextApps: { gate: 'github-actions' },
    });
    expect(resolved.repositories[0].requiredContextApps).toEqual({ gate: 'github-actions' });
    // The comparison is the same repository without the map, so the revision
    // change is the map's and nothing else.
    const withoutMap = resolvedRepo({ requiredContexts: ['gate', 'build', 'premerge'] });
    expect(resolved.policyRevision).not.toBe(withoutMap.policyRevision);
  });

  it('checks a map against the default contexts when requiredContexts is not written and changes the revision', () => {
    const parsed = parsedRepo({ requiredContextApps: { gate: 'github-actions' } });
    expect(parsed?.requiredContextApps).toEqual({ gate: 'github-actions' });

    const resolved = resolvedRepo({ requiredContextApps: { gate: 'github-actions' } });
    expect(resolved.repositories[0].requiredContexts).toEqual(['gate', 'premerge']);
    const map = resolved.repositories[0].requiredContextApps;
    expect(map).toEqual({ gate: 'github-actions' });
    expect(Object.isFrozen(map)).toBe(true);
    expect(resolved.policyRevision).not.toBe(resolvedRepo({}).policyRevision);

    const canonical = JSON.parse(canonicalMergePolicyJson(resolved)) as {
      readonly merge: { readonly repos: Record<string, Record<string, unknown>> };
    };
    expect(canonical.merge.repos['owner/repo'].requiredContextApps).toEqual({ gate: 'github-actions' });
    expect(canonical.merge.repos['owner/repo'].requiredContexts).toEqual(['gate', 'premerge']);
  });

  it('gives the same revision for two map key orders and a different revision for a changed map', () => {
    const first = resolvedRepo({
      requiredContexts: ['build', 'gate'], requiredContextApps: { build: 'app-b', gate: 'app-g' },
    });
    const second = resolvedRepo({
      requiredContexts: ['build', 'gate'], requiredContextApps: { gate: 'app-g', build: 'app-b' },
    });
    const changed = resolvedRepo({
      requiredContexts: ['build', 'gate'], requiredContextApps: { build: 'app-b', gate: 'app-h' },
    });
    expect(first.policyRevision).toBe(second.policyRevision);
    expect(first.policyRevision).not.toBe(changed.policyRevision);
  });

  it('keeps the last value of a name written twice in the JSON text', () => {
    const map = JSON.parse('{"gate":"first","gate":"github-actions"}') as Record<string, string>;
    expect(parsedRepo({ requiredContextApps: map })?.requiredContextApps).toEqual({ gate: 'github-actions' });
    expect(resolvedRepo({ requiredContextApps: map }).repositories[0].requiredContextApps).toEqual({
      gate: 'github-actions',
    });
  });

  it('refuses a map of the wrong shape or an entry count outside one to sixteen', () => {
    const arrayLike = Object.assign(Object.create(Array.prototype) as Record<string, unknown>, {
      0: 'gate',
      length: 1,
    });
    for (const value of [null, [], arrayLike, 'gate', 7, true]) {
      expectMapRefusal({ requiredContextApps: value }, 'must be an object');
    }
    expectMapRefusal({ requiredContextApps: {} }, 'must hold 1 to 16 entries');
    const seventeen = Object.fromEntries(
      Array.from({ length: 17 }, (_, at) => [`ctx-${at}`, 'github-actions']),
    );
    expectMapRefusal({ requiredContextApps: seventeen }, 'must hold 1 to 16 entries');
  });

  it('refuses reserved or symbol keys, an unlisted context and an invalid app slug', () => {
    for (const reserved of ['__proto__', 'constructor', 'prototype']) {
      const map = Object.defineProperty({}, reserved, {
        value: 'github-actions',
        enumerable: true,
        writable: true,
        configurable: true,
      });
      expectMapRefusal({ requiredContextApps: map }, 'must not use a reserved key');
    }
    expectMapRefusal({ requiredContextApps: { gate: 'github-actions', [Symbol('app')]: 'x' } }, 'must hold plain data properties only');
    expectMapRefusal({ requiredContextApps: { build: 'github-actions' } }, 'every name must be listed in requiredContexts', ['build']);
    for (const app of ['', 'GitHub-Actions', 'github actions', '..', '-github-actions', 'a'.repeat(101)]) {
      expectMapRefusal(
        { requiredContextApps: { gate: app } }, 'every app must match ^[a-z0-9][a-z0-9-]{0,99}$', [app],
      );
    }
    expectMapRefusal({ requiredContextApps: { gate: 'constructor' } }, 'must not use a reserved key');
  });

  it('refuses premerge alone or beside another named check', () => {
    expectMapRefusal({ requiredContextApps: { premerge: 'github-actions' } }, 'premerge is a commit status and can name no app');
    expectMapRefusal({ requiredContextApps: { gate: 'github-actions', premerge: 'github-actions' } }, 'premerge is a commit status and can name no app');
  });

  it('reports only the requiredContexts error when the written contexts are invalid', () => {
    const parsed = parseInstallation(fileWithRepo({
      requiredContexts: [], requiredContextApps: { gate: 'github-actions' },
    }));
    expect(parsed.ok).toBe(false);
    if (!parsed.ok) {
      expect(parsed.errors).toEqual([
        'policy.merge.repos["owner/repo"].requiredContexts: must hold 1 to 16 entries',
      ]);
    }
    expect(resolveMergePolicy(policyWithEntry({
      projectId: 'p', requiredContexts: [], requiredContextApps: { gate: 'github-actions' },
    }))).toEqual({ outcome: 'invalid', reason: 'policy-merge-invalid' });
  });

  it('refuses a secret-shaped context or app without echoing it and reports a secret refusal', () => {
    const secret = `ghp_${'a'.repeat(20)}`;
    expectMapRefusal(
      { requiredContextApps: { [secret]: 'github-actions' } }, 'must not contain secret-shaped text', [secret], 'policy-secret-shape',
    );
    expectMapRefusal(
      { requiredContextApps: { gate: secret } }, 'must not contain secret-shaped text', [secret], 'policy-secret-shape',
    );
  });

  it('refuses a getter on the entry or inside the map without invoking either getter', () => {
    let entryRuns = 0;
    const entry: Record<string, unknown> = { projectId: 'p' };
    Object.defineProperty(entry, 'requiredContextApps', {
      enumerable: true,
      get() {
        entryRuns += 1;
        return { gate: 'github-actions' };
      },
    });
    const parsed = parseInstallation(fileWithEntry(entry));
    expect(parsed.ok).toBe(false);
    expect(entryRuns).toBe(0);
    expect(resolveMergePolicy(policyWithEntry(entry))).toEqual({
      outcome: 'invalid', reason: 'policy-merge-invalid',
    });

    let mapRuns = 0;
    const map = {};
    Object.defineProperty(map, 'gate', {
      enumerable: true,
      get() {
        mapRuns += 1;
        return 'github-actions';
      },
    });
    const mapParsed = parseInstallation(fileWithRepo({ requiredContextApps: map }));
    expect(mapParsed.ok).toBe(false);
    expect(mapRuns).toBe(0);
    expect(resolveMergePolicy(policyWithEntry({ projectId: 'p', requiredContextApps: map }))).toEqual({
      outcome: 'invalid', reason: 'policy-merge-invalid',
    });
  });

  it('holds the three texts of the map as known rules', () => {
    const rules: readonly string[] = [
      'every name must be listed in requiredContexts',
      'every app must match ^[a-z0-9][a-z0-9-]{0,99}$',
      'premerge is a commit status and can name no app',
    ];
    for (const rule of rules) {
      expect(positionedRule(rule)).toBe(rule);
    }
  });
});
