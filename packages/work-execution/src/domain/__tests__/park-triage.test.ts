// POL-TRIAGE: the triage of the findings of a blocker-after-round-2 park.
import { types } from 'node:util';
import { describe, expect, it } from 'vitest';

import type { LaneRunParkFindingView } from '../park-findings-view.js';
import type { ParkTriageInput } from '../park-triage.js';
import { isSecurityPath, SECURITY_PATH_SEGMENTS, triageParkFindings } from '../park-triage.js';

/** The owned paths of the lane that raised the park. */
const OWNED = ['packages/work-execution/src/domain'];

/** The production Proxy detector, as the caller passes it. */
const isProxy = types.isProxy as unknown as (value: unknown) => boolean;

/** Triage with the trusted detector that every production caller must inject. */
function triageWithDetector(input: ParkTriageInput) {
  return triageParkFindings(input, isProxy);
}

/** A finding of the bounded view: ids, codes and paths only. */
function finding(over: Partial<LaneRunParkFindingView> = {}): LaneRunParkFindingView {
  return {
    findingId: 'finding-1',
    severity: 'blocker',
    summary: 'the review found a defect in the parser',
    filePath: 'packages/work-execution/src/domain/park-triage.ts',
    line: 12,
    ...over,
  };
}

/** The hostile-input shapes a finding summary may name, one row each. */
const HOSTILE_SHAPES: ReadonlyArray<readonly [string, string]> = [
  ['Proxy', 'a Proxy trap may report a value the target never had'],
  ['getter', 'the getter must never run on untrusted input'],
  ['-0', 'the -0 value must survive the round trip'],
  ['snapshot', 'the snapshot was taken on another head'],
  ['array hole', 'an array hole must be refused, never skipped'],
  ['prototype', 'the prototype chain must not be polluted'],
];

describe('triageParkFindings (POL-TRIAGE)', () => {
  it('triageParkFindings classifies each hostile-input shape as robustness outside security paths', () => {
    for (const [name, summary] of HOSTILE_SHAPES) {
      expect(
        triageWithDetector({ findings: [finding({ summary })], ownedPaths: OWNED, citationCleared: false }),
        name,
      ).toEqual({ kind: 'robustness' });
    }
    // The shape must be the whole word: a longer word is not the shape.
    expect(
      triageWithDetector({
        findings: [finding({ summary: 'the proxies may lie' })],
        ownedPaths: OWNED,
        citationCleared: false,
      }),
    ).toEqual({ kind: 'true-blocker' });
  });

  it('triageParkFindings classifies the same shape in a security path as a true blocker', () => {
    for (const [name, summary] of HOSTILE_SHAPES) {
      expect(
        triageWithDetector({
          findings: [finding({ summary, filePath: 'packages/work-execution/src/domain/auth/login.ts' })],
          ownedPaths: OWNED,
          citationCleared: false,
        }),
        name,
      ).toEqual({ kind: 'true-blocker' });
    }
    // A security segment anywhere in the path counts, case-insensitively.
    expect(isSecurityPath('packages/x/AUTH/login.ts')).toBe(true);
    expect(isSecurityPath('packages/x/.github/workflows/ci.yml')).toBe(true);
    expect(isSecurityPath('packages/x/lane-diff/report.txt')).toBe(true);
    expect(isSecurityPath('packages/x/parser.ts')).toBe(false);
    expect(isSecurityPath(null)).toBe(false);
    expect(isSecurityPath(undefined)).toBe(false);
    expect(SECURITY_PATH_SEGMENTS).toContain('protected');
  });

  it('triageParkFindings classifies a cleared citation or all-refuted findings as dispute', () => {
    expect(
      triageWithDetector({ findings: [finding()], ownedPaths: OWNED, citationCleared: true }),
    ).toEqual({ kind: 'dispute' });
    // Every finding of the park refuted: the park is a dispute.
    expect(
      triageWithDetector({
        findings: [finding({ findingId: 'finding-1' }), finding({ findingId: 'finding-2', severity: 'major' })],
        refutedFindingIds: ['finding-1', 'finding-2'],
        ownedPaths: OWNED,
        citationCleared: false,
      }),
    ).toEqual({ kind: 'dispute' });
    // One finding not refuted: the dispute does not hold.
    expect(
      triageWithDetector({
        findings: [finding({ findingId: 'finding-1' }), finding({ findingId: 'finding-2', severity: 'major' })],
        refutedFindingIds: ['finding-1'],
        ownedPaths: OWNED,
        citationCleared: false,
      }),
    ).toEqual({ kind: 'true-blocker' });
    // Refuted ids that could not be read claim no dispute.
    expect(
      triageWithDetector({
        findings: [finding()],
        refutedFindingIds: 'finding-1' as never,
        ownedPaths: OWNED,
        citationCleared: false,
      }),
    ).toEqual({ kind: 'true-blocker' });
    // Every finding refuted requires at least one finding: an empty finding
    // list with refuted ids is never a dispute (`every` must not be vacuous).
    expect(
      triageWithDetector({
        findings: [],
        refutedFindingIds: ['finding-1'],
        ownedPaths: OWNED,
        citationCleared: false,
      }),
    ).toEqual({ kind: 'unknown' });
  });

  it('triageParkFindings refuses a missing Proxy detector and detects a Proxy before any trap runs', () => {
    let trapCalls = 0;
    const proxy = new Proxy(
      [finding({ summary: 'a Proxy trap may report a value the target never had' })],
      {
        get(target, property, receiver): unknown {
          trapCalls += 1;
          return Reflect.get(target, property, receiver);
        },
        ownKeys(target): ArrayLike<string | symbol> {
          trapCalls += 1;
          return Reflect.ownKeys(target);
        },
      },
    );
    const input = {
      findings: proxy as never,
      ownedPaths: OWNED,
      citationCleared: false,
    };

    // Without the required detector the answer fails closed before the input is read.
    expect(triageParkFindings(input, undefined as never)).toEqual({ kind: 'unknown' });
    expect(trapCalls).toBe(0);

    // With the trusted detector the Proxy is refused before a reflection trap runs.
    expect(triageParkFindings(input, isProxy)).toEqual({ kind: 'unknown' });
    expect(trapCalls).toBe(0);

    // A Proxy on the root input whose get trap reports `citationCleared` true:
    // the detector refuses it before the citation is read, so it is unknown,
    // never a false-positive dispute.
    let rootTrapCalls = 0;
    const hostileInput = new Proxy(
      { citationCleared: false, findings: [finding()], ownedPaths: OWNED },
      {
        get(target, property, receiver): unknown {
          rootTrapCalls += 1;
          if (property === 'citationCleared') {
            return true;
          }
          return Reflect.get(target, property, receiver);
        },
      },
    );
    expect(triageParkFindings(hostileInput as never, isProxy)).toEqual({ kind: 'unknown' });
    expect(rootTrapCalls).toBe(0);
  });

  it('triageParkFindings never runs a getter on the root input and answers unknown for it', () => {
    // A blocking finding that is a true blocker, and an own getter for
    // `citationCleared` that would clear it as a dispute if it ever ran.
    let getterRan = false;
    const hostile = {
      findings: [finding()],
      ownedPaths: OWNED,
      get citationCleared(): boolean {
        getterRan = true;
        return true;
      },
    };
    expect(triageWithDetector(hostile as never)).toEqual({ kind: 'unknown' });
    expect(getterRan).toBe(false);
    // The same getter on the refuted ids and on the owned paths.
    let listGetterRan = false;
    const hostileLists = {
      findings: [finding()],
      citationCleared: false,
      get refutedFindingIds(): readonly string[] {
        listGetterRan = true;
        return ['finding-1'];
      },
      get ownedPaths(): readonly string[] {
        listGetterRan = true;
        return OWNED;
      },
    };
    expect(triageWithDetector(hostileLists as never)).toEqual({ kind: 'unknown' });
    expect(listGetterRan).toBe(false);
    // The ordinary input of the same shape, as plain data, is still a true blocker.
    expect(triageWithDetector({ findings: [finding()], ownedPaths: OWNED, citationCleared: false })).toEqual({
      kind: 'true-blocker',
    });
  });

  it('triageParkFindings returns unknown for null, empty, malformed, Proxy and getter input', () => {
    expect(triageWithDetector({ findings: null, citationCleared: false })).toEqual({ kind: 'unknown' });
    expect(triageWithDetector({ findings: undefined, citationCleared: false })).toEqual({ kind: 'unknown' });
    expect(triageWithDetector({ findings: [], citationCleared: false })).toEqual({ kind: 'unknown' });
    expect(triageWithDetector({ findings: 'finding-1' as never, citationCleared: false })).toEqual({ kind: 'unknown' });
    expect(triageWithDetector({ findings: { length: 1 } as never, citationCleared: false })).toEqual({ kind: 'unknown' });
    // An array hole: the findings are not dense.
    const holey = new Array(1) as LaneRunParkFindingView[];
    expect(triageWithDetector({ findings: holey, citationCleared: false })).toEqual({ kind: 'unknown' });
    // A Proxy: the detector refuses it before any other operation.
    const proxy = new Proxy([finding()], {});
    expect(triageWithDetector({ findings: proxy as never, citationCleared: false })).toEqual({
      kind: 'unknown',
    });
    // A hostile Proxy whose trap throws is refused whatever the detector says.
    const throwing = new Proxy([finding()], {
      get(): never {
        throw new Error('boom');
      },
    });
    expect(triageWithDetector({ findings: throwing as never, citationCleared: false })).toEqual({ kind: 'unknown' });
    // A getter on the input itself.
    const hostile = {
      citationCleared: false,
      get findings(): never {
        throw new Error('boom');
      },
    };
    expect(triageWithDetector(hostile as never)).toEqual({ kind: 'unknown' });
    // A getter on a finding: the accessor is never run, and the finding is refused.
    const withGetter = {
      ...finding({ summary: 'a Proxy trap may report a value the target never had' }),
      get summary(): string {
        throw new Error('boom');
      },
    };
    expect(triageWithDetector({ findings: [withGetter as never], ownedPaths: OWNED, citationCleared: false })).toEqual({
      kind: 'unknown',
    });
  });

  it('triageParkFindings calls a blocking finding without a hostile shape a true blocker', () => {
    expect(
      triageWithDetector({ findings: [finding()], ownedPaths: OWNED, citationCleared: false }),
    ).toEqual({ kind: 'true-blocker' });
    // One robustness-shaped finding and one ordinary blocker: the ordinary blocker wins.
    expect(
      triageWithDetector({
        findings: [
          finding({ findingId: 'finding-1', summary: 'a Proxy trap may report a value the target never had' }),
          finding({ findingId: 'finding-2' }),
        ],
        ownedPaths: OWNED,
        citationCleared: false,
      }),
    ).toEqual({ kind: 'true-blocker' });
    // A finding without a path is never robustness, and a blocker without a path is a true blocker.
    expect(
      triageWithDetector({ findings: [finding({ filePath: null })], ownedPaths: OWNED, citationCleared: false }),
    ).toEqual({ kind: 'true-blocker' });
    // A severity outside the four is not a blocking finding, so it never makes a verdict worse.
    expect(
      triageWithDetector({
        findings: [finding({ severity: 'critical' as never })],
        ownedPaths: OWNED,
        citationCleared: false,
      }),
    ).toEqual({ kind: 'unknown' });
  });

  it('triageParkFindings leaves a park with only minor findings unknown and never calls a minor finding robustness', () => {
    expect(
      triageWithDetector({
        findings: [finding({ severity: 'minor' }), finding({ findingId: 'finding-2', severity: 'nit' })],
        ownedPaths: OWNED,
        citationCleared: false,
      }),
    ).toEqual({ kind: 'unknown' });
    // A minor finding next to a blocking one never makes the verdict worse.
    expect(
      triageWithDetector({
        findings: [
          finding({ severity: 'minor' }),
          finding({ findingId: 'finding-2', summary: 'a Proxy trap may report a value the target never had' }),
        ],
        ownedPaths: OWNED,
        citationCleared: false,
      }),
    ).toEqual({ kind: 'robustness' });
  });

  it('triageParkFindings refuses robustness for a path outside the known owned paths', () => {
    const summary = 'a Proxy trap may report a value the target never had';
    // The owned paths are known and the finding is outside them.
    expect(
      triageWithDetector({
        findings: [finding({ summary, filePath: 'packages/other/src/domain/park-triage.ts' })],
        ownedPaths: OWNED,
        citationCleared: false,
      }),
    ).toEqual({ kind: 'true-blocker' });
    // The owned paths are known and empty: nothing is owned, so nothing is a robustness gap.
    expect(
      triageWithDetector({ findings: [finding({ summary })], ownedPaths: [], citationCleared: false }),
    ).toEqual({ kind: 'true-blocker' });
    // The owned paths could not be read: the verdict is decided on the finding alone.
    expect(triageWithDetector({ findings: [finding({ summary })], ownedPaths: null, citationCleared: false })).toEqual({
      kind: 'robustness',
    });
    expect(triageWithDetector({ findings: [finding({ summary })], citationCleared: false })).toEqual({
      kind: 'robustness',
    });
    // The owned paths were read but are not a list of paths: the whole answer is unknown.
    expect(
      triageWithDetector({
        findings: [finding({ summary })],
        ownedPaths: 'packages/work-execution/src/domain' as never,
        citationCleared: false,
      }),
    ).toEqual({ kind: 'unknown' });
  });
});
