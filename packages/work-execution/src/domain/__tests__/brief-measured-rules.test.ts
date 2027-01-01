// The pure measured rules over facts that a caller read from a brief.
import { types } from 'node:util';
import { describe, expect, it } from 'vitest';

import { checkMeasuredBriefRules } from '../brief-measured-rules.js';

const INVALID = { ok: false, reason: 'invalid-input' };
const PASSED = { ok: true, refused: false, findings: [] };
const TEST_PATH = 'packages/work-execution/src/domain/__tests__/sample.test.ts';
const SHELL_PATH = 'tests/sample.test.sh';
const LIST_KEYS = [
  'owned',
  'addedTests',
  'gateCommands',
  'laneCommands',
  'briefDepends',
  'resolvedUnitIds',
  'notesDepends',
];

type Facts = Record<string, unknown>;

function owned(path: string, lineCountAtBase: unknown = 10, isNew: unknown = false): Facts {
  return { path, isNew, lineCountAtBase };
}

function ownedFiles(count: number, lineCountAtBase: number | null = 0): Facts[] {
  return Array.from({ length: count }, (_, index) => owned(`src/file-${index}.ts`, lineCountAtBase));
}

function names(count: number, prefix = 'unit-'): string[] {
  return Array.from({ length: count }, (_, index) => `${prefix}${index}`);
}

function facts(overrides: Facts = {}): Facts {
  return {
    unitId: 'sample-1',
    owned: [owned('src/sample.ts', 120), owned(TEST_PATH, null, true)],
    addedTests: [TEST_PATH],
    gateCommands: ['yarn build', `yarn vitest run ${TEST_PATH}`],
    hasBreakAndRestoreStep: true,
    briefDepends: ['dep-a'],
    notesDepends: ['dep-a'],
    resolvedUnitIds: ['dep-a', 'dep-b'],
    splitWaiver: false,
    modes: {},
    ...overrides,
  };
}

function check(overrides: Facts = {}): ReturnType<typeof checkMeasuredBriefRules> {
  return checkMeasuredBriefRules(facts(overrides), types.isProxy);
}

function finding(rule: string, subject: string | null = null, mode = 'enforce'): Facts {
  return { rule, mode, subject };
}

function refusedWith(...findings: Facts[]): Facts {
  return { ok: true, refused: true, findings };
}

/** What the rules say about one test path when `command` is the only gate command. */
function gate(command: string, path = TEST_PATH): ReturnType<typeof checkMeasuredBriefRules> {
  return check({ addedTests: [path], gateCommands: [command] });
}

describe('checkMeasuredBriefRules', () => {
  it('passes a brief that breaks no rule', () => {
    expect(check()).toEqual(PASSED);
    expect(check({ addedTests: [], gateCommands: [], hasBreakAndRestoreStep: false })).toEqual(PASSED);
    expect(check({ unitId: 'bad id' })).not.toEqual(PASSED);
  });

  it('reports the id, owned cap and size rules and downgrades two under a waiver', () => {
    expect(check({ unitId: 'a'.repeat(19) })).toEqual(PASSED);
    expect(check({ unitId: 'Az09._-' })).toEqual(PASSED);
    for (const unitId of ['a'.repeat(20), 'a b', 'a/b', 'a\n', 'é']) {
      expect(check({ unitId }), unitId).toEqual(refusedWith(finding('id-length', unitId)));
    }

    expect(check({ owned: ownedFiles(6) })).toEqual(PASSED);
    expect(check({ owned: ownedFiles(7) })).toEqual(refusedWith(finding('owned-cap')));

    const atSize = [owned('src/a.ts', 2_500), owned('src/b.ts', 3_500), owned('src/c.ts', null, true)];
    expect(check({ owned: atSize })).toEqual(PASSED);
    expect(check({ owned: [...atSize, owned('src/d.ts', 1)] })).toEqual(refusedWith(finding('size-estimate')));

    const overBoth = { unitId: 'a b', owned: ownedFiles(7, 1_000) };
    expect(check(overBoth)).toEqual(
      refusedWith(finding('id-length', 'a b'), finding('owned-cap'), finding('size-estimate')),
    );
    const modes = { 'owned-cap': 'enforce', 'size-estimate': 'enforce' };
    expect(check({ ...overBoth, splitWaiver: true, modes })).toEqual(
      refusedWith(finding('id-length', 'a b'), finding('owned-cap', null, 'warn'), finding('size-estimate', null, 'warn')),
    );
  });

  it('counts a test as run only when a gate command names it', () => {
    const suffix = 'src/domain/__tests__/sample.test.ts';
    const accepted: readonly (readonly [string, string])[] = [
      [`vitest run ${TEST_PATH}`, TEST_PATH],
      [`node_modules/.bin/vitest run ${TEST_PATH}`, TEST_PATH],
      [`yarn vitest run ${TEST_PATH}`, TEST_PATH],
      [`npx vitest run ${TEST_PATH}`, TEST_PATH],
      [`yarn workspace @fleet/work-execution vitest run ${suffix}`, TEST_PATH],
      [`yarn workspace @fleet/work-execution test ${suffix}`, TEST_PATH],
      [`yarn  workspace @fleet/work-execution test --bail other.test.ts ${suffix}`, TEST_PATH],
      ['vitest run sample.test.ts', TEST_PATH],
      [`vitest run x ${TEST_PATH}`, TEST_PATH],
      ...['sh', 'dash', 'bash', 'zsh'].map((shell) => [`${shell} ${SHELL_PATH}`, SHELL_PATH] as const),
      [`sh -e ${SHELL_PATH}`, SHELL_PATH],
      [`sh x ${SHELL_PATH}`, SHELL_PATH],
    ];
    for (const [command, path] of accepted) {
      expect(gate(command, path), command).toEqual(PASSED);
    }

    const rejected: readonly (readonly [string, string])[] = [
      [`echo ${TEST_PATH}`, TEST_PATH],
      [`echo vitest run ${TEST_PATH}`, TEST_PATH],
      [`echo 'vitest run' ${TEST_PATH}`, TEST_PATH],
      ...["'", '"', '`', '\\', '$', ';', '|', '&', '<', '>', '\n', '\t'].map(
        (mark) => [`vitest run ${TEST_PATH} ${mark}`, TEST_PATH] as const,
      ),
      // A path in a comment is not run; the same commands without the comment are accepted above.
      [`vitest run x # ${TEST_PATH}`, TEST_PATH],
      [`vitest run x #${TEST_PATH}`, TEST_PATH],
      [`sh x # ${SHELL_PATH}`, SHELL_PATH],
      // A path that is only a substring, in either direction.
      [`vitest run ${TEST_PATH}x`, TEST_PATH],
      [`vitest run x/${TEST_PATH}`, TEST_PATH],
      ['vitest run ample.test.ts', TEST_PATH],
      ['vitest run src/domain/__tests__', TEST_PATH],
      // An option token never names a test, even when the path ends with it.
      ['vitest run --sample.test.ts', 'src/--sample.test.ts'],
      [`vitest run --config=${TEST_PATH}`, TEST_PATH],
      ['', TEST_PATH],
      ['vitest run', TEST_PATH],
      [`vitest ${TEST_PATH}`, TEST_PATH],
      [`${TEST_PATH} vitest run`, TEST_PATH],
      [`notvitest run ${TEST_PATH}`, TEST_PATH],
      [`yarn test ${TEST_PATH}`, TEST_PATH],
      [`npx workspace @fleet/work-execution test ${TEST_PATH}`, TEST_PATH],
      [`yarn workspace @fleet/work-execution build ${TEST_PATH}`, TEST_PATH],
      [`yarn workspace test ${TEST_PATH}`, TEST_PATH],
      [`sh ${TEST_PATH}`, TEST_PATH],
      [`vitest run ${SHELL_PATH}`, SHELL_PATH],
      [`fish ${SHELL_PATH}`, SHELL_PATH],
      ['sh sample.test.sh', SHELL_PATH],
      [`sh ${SHELL_PATH}x`, SHELL_PATH],
      [SHELL_PATH, SHELL_PATH],
    ];
    for (const [command, path] of rejected) {
      expect(gate(command, path), command).toEqual(refusedWith(finding('gate-tests', path)));
    }

    // One finding per distinct test, in code-unit order; the named test is not among them.
    expect(check({ addedTests: ['src/b.test.ts', TEST_PATH, 'src/a.test.ts', 'src/B.test.ts', 'src/b.test.ts'] })).toEqual(
      refusedWith(
        finding('gate-tests', 'src/B.test.ts'),
        finding('gate-tests', 'src/a.test.ts'),
        finding('gate-tests', 'src/b.test.ts'),
      ),
    );
  });

  it('asks for a break-and-restore step only when tests are added', () => {
    expect(check({ hasBreakAndRestoreStep: false })).toEqual(refusedWith(finding('break-restore')));
    expect(check({ hasBreakAndRestoreStep: true })).toEqual(PASSED);
    expect(check({ hasBreakAndRestoreStep: false, addedTests: [] })).toEqual(PASSED);
  });

  it('reports missing notes and never reads them as agreement', () => {
    expect(check({ notesDepends: null })).toEqual(refusedWith(finding('notes-missing')));
    expect(check({ notesDepends: null, briefDepends: [] })).toEqual(refusedWith(finding('notes-missing')));
    expect(check({ notesDepends: null, briefDepends: ['gone'] })).toEqual(
      refusedWith(finding('notes-missing'), finding('depends-unresolved', 'gone')),
    );
    expect(check({ notesDepends: [], briefDepends: [] })).toEqual(PASSED);
    expect(check({ notesDepends: [] })).toEqual(refusedWith(finding('depends-mismatch', 'dep-a')));
  });

  it('reports each dependency that differs or does not resolve', () => {
    expect(check({ briefDepends: ['dep-b', 'dep-a', 'dep-a'], notesDepends: ['dep-a', 'dep-b'] })).toEqual(PASSED);
    expect(
      check({
        briefDepends: ['dep-b', 'dep-a', 'both-gone', 'dep-b'],
        notesDepends: ['notes-gone', 'both-gone', 'dep-a', 'Notes-gone', 'notes-gone'],
      }),
    ).toEqual(
      refusedWith(
        finding('depends-mismatch', 'Notes-gone'),
        finding('depends-mismatch', 'dep-b'),
        finding('depends-mismatch', 'notes-gone'),
        finding('depends-unresolved', 'Notes-gone'),
        finding('depends-unresolved', 'both-gone'),
        finding('depends-unresolved', 'notes-gone'),
      ),
    );
  });

  it('warns on wide test commands in the lane of a platform-gated brief', () => {
    const wide: readonly string[] = [
      'yarn test',
      'yarn test:bin',
      'yarn test:e2e',
      'turbo run test',
      "npx turbo run test --filter='...[origin/main]'",
      'yarn turbo run test --filter=...[origin/main]',
      'yarn workspace @fleet/cli turbo run test --filter=...[origin/main]',
      'yarn build && yarn test',
      'yarn lint; yarn test:e2e',
    ];
    for (const command of wide) {
      expect(check({ platformGate: true, laneCommands: [command] }), command).toEqual({
        ok: true,
        refused: false,
        findings: [finding('wide-test-command', command, 'warn')],
      });
    }
  });

  it('does not warn on targeted workspace tests or build and lint commands', () => {
    const laneCommands = [
      'yarn workspace @fleet/cli test src/a.test.ts',
      'yarn workspace @fleet/work-execution vitest run src/a.test.ts',
      'yarn build',
      'yarn typecheck',
      'yarn lint',
    ];
    expect(check({ platformGate: true, laneCommands })).toEqual(PASSED);
  });

  it('does not inspect laneCommands unless the unit has the platform gate', () => {
    expect(check({ platformGate: false, laneCommands: ['yarn test', 'turbo run test'] })).toEqual(PASSED);
    expect(check({ laneCommands: ['yarn test', 'turbo run test'] })).toEqual(PASSED);
  });

  it('never reads the gate commands for the wide test command rule', () => {
    expect(check({
      platformGate: true,
      addedTests: [],
      gateCommands: ['yarn test', 'yarn test:bin', 'yarn test:e2e', 'turbo run test'],
    })).toEqual(PASSED);
  });

  it('refuses a non-boolean platformGate and honours an explicit enforce mode', () => {
    for (const platformGate of ['yes', 1, null, {}, []]) {
      expect(check({ platformGate }), JSON.stringify(platformGate)).toEqual(INVALID);
    }
    expect(check({ platformGate: true, laneCommands: ['yarn test'], modes: { 'wide-test-command': 'enforce' } })).toEqual(
      refusedWith(finding('wide-test-command', 'yarn test')),
    );
  });

  it('sets refused only for enforce findings', () => {
    const cases: readonly (readonly [string, Facts, string | null])[] = [
      ['id-length', { unitId: 'a b' }, 'a b'],
      ['owned-cap', { owned: ownedFiles(7) }, null],
      ['size-estimate', { owned: [owned('src/a.ts', 6_001)] }, null],
      ['gate-tests', { gateCommands: [] }, TEST_PATH],
      ['break-restore', { hasBreakAndRestoreStep: false }, null],
      ['notes-missing', { notesDepends: null }, null],
      ['depends-mismatch', { notesDepends: ['dep-a', 'dep-b'] }, 'dep-b'],
      ['depends-unresolved', { resolvedUnitIds: [] }, 'dep-a'],
    ];
    for (const [rule, change, subject] of cases) {
      expect(check({ ...change, modes: { [rule]: 'enforce' } }), rule).toEqual(refusedWith(finding(rule, subject)));
      expect(check({ ...change, modes: { [rule]: 'warn' } }), rule).toEqual({
        ok: true,
        refused: false,
        findings: [finding(rule, subject, 'warn')],
      });
    }
    // One enforce finding beside a warn finding still refuses.
    expect(check({ unitId: 'a b', hasBreakAndRestoreStep: false, modes: { 'id-length': 'warn' } })).toEqual(
      refusedWith(finding('id-length', 'a b', 'warn'), finding('break-restore')),
    );
  });

  it('refuses an unknown rule name or mode', () => {
    expect(check({ modes: { 'id-length': 'warn', 'gate-tests': 'enforce' } })).toEqual(PASSED);
    const refused: readonly unknown[] = [
      { 'id-size': 'warn' },
      { toString: 'warn' },
      { 'id-length': 'off' },
      { 'id-length': 'WARN' },
      { 'id-length': null },
      { 'id-length': true },
      { 'id-length': ['warn'] },
      null,
      [],
      'warn',
    ];
    for (const modes of refused) {
      expect(check({ modes }), JSON.stringify(modes)).toEqual(INVALID);
    }
  });

  it('accepts each declared limit at its value and refuses one beyond it', () => {
    const paths = (count: number): string[] => names(count, 'src/t-').map((path) => `${path}.test.ts`);
    const limits: readonly (readonly [string, (size: number) => Facts, number])[] = [
      ['unitId length', (size) => ({ unitId: 'a'.repeat(size) }), 128],
      ['owned', (size) => ({ owned: ownedFiles(size) }), 64],
      ['addedTests', (size) => ({ addedTests: paths(size) }), 64],
      ['gateCommands', (size) => ({ gateCommands: names(size) }), 32],
      ['laneCommands', (size) => ({ laneCommands: names(size) }), 32],
      ['command length', (size) => ({ gateCommands: ['x'.repeat(size)] }), 1_024],
      ['lane command length', (size) => ({ laneCommands: ['x'.repeat(size)] }), 1_024],
      ['briefDepends', (size) => ({ briefDepends: names(size) }), 64],
      ['notesDepends', (size) => ({ notesDepends: names(size) }), 64],
      ['resolvedUnitIds', (size) => ({ resolvedUnitIds: names(size) }), 64],
      ['briefDepends id length', (size) => ({ briefDepends: ['a'.repeat(size)] }), 128],
      ['notesDepends id length', (size) => ({ notesDepends: ['a'.repeat(size)] }), 128],
      ['resolvedUnitIds id length', (size) => ({ resolvedUnitIds: ['a'.repeat(size)] }), 128],
    ];
    for (const [label, change, limit] of limits) {
      expect(check(change(limit)), label).toMatchObject({ ok: true });
      expect(check(change(limit + 1)), label).toEqual(INVALID);
    }

    // Every list at its limit at once still fits the bounds of the one read: 598 nodes, below the node cap.
    const full = {
      owned: ownedFiles(64),
      addedTests: paths(64),
      gateCommands: [`vitest run ${paths(64).join(' ')}`.slice(0, 1_024), ...names(31)],
      laneCommands: names(32),
      platformGate: true,
      briefDepends: names(64),
      notesDepends: names(64),
      resolvedUnitIds: names(64),
      modes: {
        'id-length': 'warn',
        'owned-cap': 'warn',
        'size-estimate': 'warn',
        'gate-tests': 'warn',
        'break-restore': 'warn',
        'notes-missing': 'warn',
        'depends-mismatch': 'warn',
        'depends-unresolved': 'warn',
        'wide-test-command': 'warn',
      },
    };
    expect(check(full)).toMatchObject({ ok: true, refused: false });

    const largest = Number.MAX_SAFE_INTEGER;
    expect(check({ owned: [owned('src/a.ts', largest)] })).toEqual(refusedWith(finding('size-estimate')));
    expect(check({ owned: [owned('src/a.ts', largest + 1)] })).toEqual(INVALID);
    expect(check({ owned: [owned('src/a.ts', 0)] })).toEqual(PASSED);
    expect(check({ owned: [owned('src/a.ts', -1)] })).toEqual(INVALID);
  });

  it('refuses a hostile or malformed argument without running a trap', () => {
    let touched = 0;
    const touch = (): never => {
      touched += 1;
      throw new Error('a getter or a trap ran');
    };
    const trapped = <T extends object>(target: T): T =>
      new Proxy(target, { get: touch, has: touch, ownKeys: touch, getPrototypeOf: touch, getOwnPropertyDescriptor: touch });
    const withGetter = (target: Facts, key: string): Facts =>
      Object.defineProperty(target, key, { enumerable: true, configurable: true, get: touch });
    const withOwnKey = (target: Facts, key: string): Facts =>
      Object.defineProperty(target, key, { enumerable: true, value: {} });
    const without = (key: string): Facts => {
      const partial = facts();
      delete partial[key];
      return partial;
    };
    const hole = ['dep-a', 'dep-b', 'dep-a'];
    delete hole[1];

    const whole: readonly (readonly [string, unknown])[] = [
      ['null', null],
      ['undefined', undefined],
      ['a number', 7],
      ['a string', 'brief'],
      ['an array', [facts()]],
      ['a Proxy', trapped(facts())],
      ['a getter', withGetter(facts(), 'unitId')],
      ['an unknown key', facts({ extra: 1 })],
      ['a symbol key', { ...facts(), [Symbol('extra')]: 1 }],
      ...['__proto__', 'constructor', 'prototype'].map((key) => [key, withOwnKey(facts(), key)] as const),
      ...Object.keys(facts()).map((key) => [`missing ${key}`, without(key)] as const),
    ];
    for (const [label, input] of whole) {
      expect(checkMeasuredBriefRules(input, types.isProxy), label).toEqual(INVALID);
    }

    const badLists: readonly unknown[] = [
      undefined,
      7,
      'dep-a',
      {},
      { length: 4_294_967_295 },
      hole,
      new Array(4_294_967_295),
      trapped([]),
      [trapped({})],
      withGetter([] as unknown as Facts, '0'),
      [null],
      [undefined],
      [7],
      [['dep-a']],
    ];
    for (const key of LIST_KEYS) {
      badLists.forEach((value, index) => {
        expect(check({ [key]: value }), `${key} row ${index}`).toEqual(INVALID);
      });
      if (key !== 'gateCommands' && key !== 'laneCommands') {
        expect(check({ [key]: [''] }), `${key} empty text`).toEqual(INVALID);
      }
      if (key !== 'notesDepends') {
        expect(check({ [key]: null }), `${key} null`).toEqual(INVALID);
      }
    }

    const badScalars: readonly Facts[] = [
      ...[null, '', 7].map((unitId) => ({ unitId })),
      ...[null, 0, 'true'].map((hasBreakAndRestoreStep) => ({ hasBreakAndRestoreStep })),
      ...[null, 0, 'false'].map((splitWaiver) => ({ splitWaiver })),
      ...['10', 1.5, Number.NaN, Number.POSITIVE_INFINITY, true].map((count) => ({ owned: [owned('src/a.ts', count)] })),
      ...[null, 0, 'true'].map((isNew) => ({ owned: [owned('src/a.ts', 1, isNew)] })),
      { owned: [{ path: 'src/a.ts', isNew: false }] },
      { owned: [{ ...owned('src/a.ts'), extra: 1 }] },
      { owned: [withGetter(owned('src/a.ts'), 'path')] },
      { owned: [withOwnKey(owned('src/a.ts'), '__proto__')] },
      { modes: trapped({}) },
      { modes: withGetter({}, 'id-length') },
      { modes: withOwnKey({}, '__proto__') },
    ];
    badScalars.forEach((change, index) => {
      expect(check(change), `scalar row ${index}`).toEqual(INVALID);
    });

    for (const path of ['/src/a.test.ts', 'C:/src/a.test.ts', 'C:a.test.ts', 'src\\a.test.ts', '../a.test.ts', '.', '', null]) {
      expect(check({ owned: [{ path, isNew: false, lineCountAtBase: 1 }] }), `owned ${path}`).toEqual(INVALID);
      expect(check({ addedTests: [path] }), `added ${path}`).toEqual(INVALID);
    }

    expect(checkMeasuredBriefRules(facts(), undefined as unknown as typeof types.isProxy)).toEqual(INVALID);
    expect(touched).toBe(0);
    expect(check()).toEqual(PASSED);
  });
});
