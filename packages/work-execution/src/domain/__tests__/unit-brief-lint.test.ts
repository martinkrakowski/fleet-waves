// WUO10: the pure lint of a brief read as facts.
import { types } from 'node:util';
import { describe, expect, it } from 'vitest';

import { lintBriefFacts } from '../unit-brief-lint.js';

const INVALID = { ok: false, reason: 'invalid-input' };
const TEST_PATH = 'packages/work-execution/src/domain/__tests__/unit-brief-lint.test.ts';
const SOURCE_PATH = 'packages/work-execution/src/domain/unit-brief-lint.ts';

function brief(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    unitId: 'WUO10',
    venue: 'fleet-waves',
    tier: 1,
    acceptanceTitles: ['reports a missing venue and missing acceptance titles'],
    ownedPaths: [SOURCE_PATH, TEST_PATH],
    dependsOn: [],
    ...overrides,
  };
}

function envelope(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    briefs: [brief()],
    knownUnitIds: ['WUO10', 'WUO1'],
    mergedUnitIds: [],
    generatedCompanions: [],
    limits: { maxOwnedFiles: 3 },
    ...overrides,
  };
}

function lint(input: unknown): ReturnType<typeof lintBriefFacts> {
  return lintBriefFacts(input, types.isProxy);
}

function findingsOf(input: unknown): readonly unknown[] {
  const result = lint(input);
  if (!result.ok) {
    throw new Error('the lint must not refuse this input');
  }
  return result.findings;
}

describe('lintBriefFacts (WUO10)', () => {
  it('reports a missing venue and missing acceptance titles', () => {
    const findings = findingsOf(envelope({ briefs: [brief({ venue: '', acceptanceTitles: [] })] }));
    expect(findings).toEqual([
      { unitId: 'WUO10', code: 'missing-acceptance-titles', severity: 'error' },
      { unitId: 'WUO10', code: 'missing-venue', severity: 'error' },
    ]);
  });

  it('reports an over-size unit and a missing companion test', () => {
    const untested = 'packages/work-execution/src/domain/other.ts';
    const findings = findingsOf(
      envelope({
        briefs: [
          brief({ unitId: 'A-over', ownedPaths: [SOURCE_PATH, TEST_PATH, 'docs/a.md', 'docs/b.md'] }),
          brief({ unitId: 'B-untested', ownedPaths: [untested] }),
          brief({
            unitId: 'C-nested-test',
            ownedPaths: [untested, 'packages/work-execution/src/domain/__tests__/other.test.ts'],
          }),
          brief({
            unitId: 'D-adjacent-test',
            ownedPaths: [untested, 'packages/work-execution/src/domain/other.test.ts'],
          }),
          brief({
            unitId: 'E-exempt',
            ownedPaths: ['packages/work-execution/src/domain/index.ts', 'scripts/tool.ts', 'docs/readme.md'],
          }),
        ],
        knownUnitIds: [],
      }),
    );
    expect(findings).toEqual([
      { unitId: 'A-over', code: 'over-size', severity: 'error' },
      { unitId: 'B-untested', code: 'missing-companion-test', severity: 'error' },
    ]);
  });

  it('reports a missing generated companion and an unknown dependency', () => {
    const pairs = [{ source: 'docs/schema.yaml', companion: 'docs/schema.generated.ts' }];
    const findings = findingsOf(
      envelope({
        briefs: [
          brief({ unitId: 'A-missing', ownedPaths: ['docs/schema.yaml'], dependsOn: ['WUO404'] }),
          brief({ unitId: 'B-both', ownedPaths: ['docs/schema.yaml', 'docs/schema.generated.ts'] }),
          brief({ unitId: 'C-unrelated', ownedPaths: ['docs/other.md'] }),
        ],
        generatedCompanions: pairs,
      }),
    );
    expect(findings).toEqual([
      { unitId: 'A-missing', code: 'missing-generated-companion', severity: 'error' },
      { unitId: 'A-missing', code: 'unknown-dependency', severity: 'error' },
    ]);
  });

  it('reports a merged dependency as info and nothing for a clean brief', () => {
    const findings = findingsOf(
      envelope({
        briefs: [brief({ unitId: 'A-merged', dependsOn: ['WUO1'] }), brief({ unitId: 'B-clean', dependsOn: ['WUO10'] })],
        mergedUnitIds: ['WUO1'],
      }),
    );
    expect(findings).toEqual([{ unitId: 'A-merged', code: 'merged-dependency', severity: 'info' }]);
    expect(findingsOf(envelope())).toEqual([]);
  });

  it('sorts findings by unit id and then code and does not mutate its input', () => {
    const input = envelope({
      briefs: [
        brief({ unitId: 'b', venue: '', dependsOn: ['x'] }),
        brief({ unitId: 'a', acceptanceTitles: [], venue: '' }),
      ],
    });
    const before = JSON.stringify(input);
    const findings = findingsOf(input) as readonly { unitId: string; code: string }[];
    expect(findings.map((finding) => `${finding.unitId}:${finding.code}`)).toEqual([
      'a:missing-acceptance-titles',
      'a:missing-venue',
      'b:missing-venue',
      'b:unknown-dependency',
    ]);
    expect(JSON.stringify(input)).toBe(before);
  });

  it('refuses malformed and adversarial inputs for brief lint without throwing or invoking getters', () => {
    let getterCalls = 0;
    let trapCalls = 0;
    const countTrap = (): never => {
      trapCalls += 1;
      throw new Error('trap');
    };
    const getterEnvelope = envelope();
    Object.defineProperty(getterEnvelope, 'briefs', {
      enumerable: true,
      get() {
        getterCalls += 1;
        throw new Error('getter');
      },
    });
    const proxied = new Proxy(envelope(), { get: countTrap, ownKeys: countTrap, getOwnPropertyDescriptor: countTrap });
    const pollutedKey = JSON.parse('{"__proto__": {"polluted": true}}') as Record<string, unknown>;
    const hostile: readonly [string, unknown][] = [
      ['null', null],
      ['undefined', undefined],
      ['non-object envelope', 'text'],
      ['array envelope', []],
      ['missing key', { briefs: [] }],
      ['extra key', envelope({ extra: 1 })],
      ['throwing getter', getterEnvelope],
      ['proxy envelope', proxied],
      ['proxy brief', envelope({ briefs: [new Proxy(brief(), { get: countTrap, ownKeys: countTrap })] })],
      ['non-iterable briefs', envelope({ briefs: { length: 1, 0: brief() } })],
      ['sparse briefs', envelope({ briefs: new Array(2) })],
      ['sparse owned paths', envelope({ briefs: [brief({ ownedPaths: new Array(2) })] })],
      ['enormous array length', envelope({ briefs: new Array(1_000_000) })],
      ['lying array-like length', envelope({ knownUnitIds: { length: 2 ** 31, 0: 'a' } })],
      ['number for a string', envelope({ briefs: [brief({ venue: 7 })] })],
      ['string for a number', envelope({ briefs: [brief({ tier: '1' })] })],
      ['number in a path list', envelope({ briefs: [brief({ ownedPaths: [3] })] })],
      ['tier below range', envelope({ briefs: [brief({ tier: -1 })] })],
      ['tier above range', envelope({ briefs: [brief({ tier: 3 })] })],
      ['fractional tier', envelope({ briefs: [brief({ tier: 1.5 })] })],
      ['duplicate unit id', envelope({ briefs: [brief(), brief()] })],
      ['polluting key in envelope', { ...envelope(), ...pollutedKey }],
      ['polluting key in brief', envelope({ briefs: [{ ...brief(), ...pollutedKey }] })],
      ['constructor key', envelope({ briefs: [{ ...brief(), constructor: 'x' }] })],
      ['prototype key', envelope({ limits: { maxOwnedFiles: 3, prototype: 1 } })],
      ['companion without source', envelope({ generatedCompanions: [{ companion: 'a' }] })],
      ['companion without companion', envelope({ generatedCompanions: [{ source: 'a' }] })],
      ['companion with a number', envelope({ generatedCompanions: [{ source: 1, companion: 'a' }] })],
      ['companion with an empty path', envelope({ generatedCompanions: [{ source: 'a', companion: '' }] })],
      ['maxOwnedFiles zero', envelope({ limits: { maxOwnedFiles: 0 } })],
      ['maxOwnedFiles too large', envelope({ limits: { maxOwnedFiles: 16 } })],
      ['maxOwnedFiles fractional', envelope({ limits: { maxOwnedFiles: 2.5 } })],
      ['maxOwnedFiles string', envelope({ limits: { maxOwnedFiles: '3' } })],
      ['too many briefs', envelope({ briefs: Array.from({ length: 513 }, (_, i) => brief({ unitId: `u${i}` })) })],
      ['too many paths', envelope({ briefs: [brief({ ownedPaths: Array.from({ length: 257 }, (_, i) => `p${i}`) })] })],
      ['too many dependencies', envelope({ briefs: [brief({ dependsOn: Array.from({ length: 65 }, (_, i) => `d${i}`) })] })],
      ['over-long string', envelope({ briefs: [brief({ venue: 'v'.repeat(257) })] })],
    ];
    for (const [name, input] of hostile) {
      expect(() => lintBriefFacts(input, types.isProxy), name).not.toThrow();
      expect(lintBriefFacts(input, types.isProxy), name).toEqual(INVALID);
    }
    expect(getterCalls).toBe(0);
    expect(trapCalls).toBe(0);
    expect(lintBriefFacts(envelope())).toEqual(INVALID);
    expect(lintBriefFacts(envelope(), 'not a function' as never)).toEqual(INVALID);
    expect(
      lintBriefFacts(envelope(), () => {
        throw new Error('detector');
      }),
    ).toEqual(INVALID);
  });

  it('accepts the declared bounds exactly', () => {
    const paths = Array.from({ length: 15 }, (_, i) => `docs/file-${i}.md`);
    const result = lint(envelope({ briefs: [brief({ ownedPaths: paths })], limits: { maxOwnedFiles: 15 } }));
    expect(result).toEqual({ ok: true, findings: [] });
    const oversize = lint(envelope({ briefs: [brief({ ownedPaths: paths })], limits: { maxOwnedFiles: 14 } }));
    expect(oversize).toEqual({ ok: true, findings: [{ unitId: 'WUO10', code: 'over-size', severity: 'error' }] });
  });
});
