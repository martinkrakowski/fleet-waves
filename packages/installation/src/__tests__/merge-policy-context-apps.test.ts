import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

import { parseInstallation } from '../parse.js';
import { MERGE_POLICY_BOUNDS, readRequiredContextApps, resolveMergePolicy } from '../policy.js';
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

/** A tracked installation file with a merge repository that holds the map. */
function fileWithMap(): Record<string, unknown> {
  const file = JSON.parse(
    readFileSync(new URL('../../../../installation.example/multi-machine/fleet.json', import.meta.url), 'utf8'),
  ) as Record<string, unknown>;
  const policy = file.policy as Record<string, unknown>;
  const map = { gate: 'github-actions' };
  policy.merge = { repos: { 'owner/repo': { projectId: 'p', requiredContextApps: map } } };
  return file;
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

  it('refuses a file that holds the map, as an unknown key', () => {
    const parsed = parseInstallation(fileWithMap());
    expect(parsed.ok).toBe(false);
    if (!parsed.ok) {
      expect(parsed.errors).toContain('policy.merge.repos["owner/repo"]: unknown key');
    }
  });

  it('reads nothing of the map outside the reader', () => {
    const section = {
      merge: { repos: { 'owner/repo': { projectId: 'p', requiredContextApps: { gate: 'github-actions' } } } },
    } as unknown as PolicySection;
    expect(resolveMergePolicy(section)).toEqual({
      outcome: 'invalid',
      reason: 'policy-merge-invalid',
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
