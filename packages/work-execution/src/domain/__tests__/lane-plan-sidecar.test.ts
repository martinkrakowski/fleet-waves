import { describe, expect, it } from 'vitest';

import * as barrel from '../index.js';
import { LANE_PLAN_LIMITS } from '../lane-plan-records.js';
import {
  canonicalLanePlanSidecarJson,
  parseLanePlanSidecar,
} from '../lane-plan-sidecar.js';

/**
 * Secret-shaped fakes are assembled at runtime from inert pieces so this file
 * never contains a credential-shaped literal.
 */
function fakeSecretShape(): string {
  return `gh${'p_'}${'A'.repeat(30)}`;
}

const VALID = {
  schemaVersion: 1,
  projectId: 'example-project',
  planId: '2026-10-27_example',
  revision: 3,
  doc: 'docs/planning/2026-10-27_example-plan.md',
  lanes: [
    {
      laneId: 'A1',
      scope: 'Records',
      packages: ['work-execution'],
      sharedFiles: ['.architecture/manifest.yaml'],
      tier: 2,
      after: [],
      decisions: ['D1'],
    },
    {
      laneId: 'A2',
      renamedFrom: 'A-two',
      scope: 'Stores',
      packages: ['work-execution'],
      tier: 2,
      after: ['A1', 'other-plan/B1', 'other-project/third-plan/C1'],
      brief: '.lane/brief-a2.md',
    },
    {
      laneId: 'A3',
      scope: 'Docs',
      packages: ['docs'],
      tier: 0,
      after: [],
      status: 'dropped',
      mergedPr: { repository: 'example-org/example-repo', number: 251 },
    },
  ],
  decisions: [{ id: 'D1', question: 'Which store?', default: 'A file store', state: 'open' }],
  exclusiveOrder: [{ file: '.architecture/manifest.yaml', lanes: ['A1', 'A2'] }],
};

function refusedErrors(input: unknown): readonly string[] {
  const result = parseLanePlanSidecar(input);
  if (result.ok) {
    throw new Error('expected parse failure');
  }
  return result.errors;
}

function cloneValid(): Record<string, unknown> {
  return structuredClone(VALID) as Record<string, unknown>;
}

function withLane(index: number, patch: Record<string, unknown>): unknown {
  const copy = cloneValid();
  const lanes = copy.lanes as Record<string, unknown>[];
  Object.assign(lanes[index], patch);
  return copy;
}

describe('parseLanePlanSidecar', () => {
  it('accepts VALID and normalises it', () => {
    const result = parseLanePlanSidecar(VALID);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.sidecar).toEqual({
      schemaVersion: 1,
      projectId: 'example-project',
      planId: '2026-10-27_example',
      revision: 3,
      doc: 'docs/planning/2026-10-27_example-plan.md',
      featureSet: null,
      lanes: [
        {
          laneId: 'A1',
          renamedFrom: null,
          scope: 'Records',
          packages: ['work-execution'],
          sharedFiles: ['.architecture/manifest.yaml'],
          tier: 2,
          after: [],
          decisions: ['D1'],
          status: 'planned',
          brief: null,
          mergedPr: null,
          rollupOf: false,
        },
        {
          laneId: 'A2',
          renamedFrom: 'A-two',
          scope: 'Stores',
          packages: ['work-execution'],
          sharedFiles: [],
          tier: 2,
          after: [
            { projectId: 'example-project', planId: '2026-10-27_example', laneId: 'A1' },
            { projectId: 'example-project', planId: 'other-plan', laneId: 'B1' },
            { projectId: 'other-project', planId: 'third-plan', laneId: 'C1' },
          ],
          decisions: [],
          status: 'planned',
          brief: '.lane/brief-a2.md',
          mergedPr: null,
          rollupOf: false,
        },
        {
          laneId: 'A3',
          renamedFrom: null,
          scope: 'Docs',
          packages: ['docs'],
          sharedFiles: [],
          tier: 0,
          after: [],
          decisions: [],
          status: 'dropped',
          brief: null,
          mergedPr: { repository: 'example-org/example-repo', number: 251 },
          rollupOf: false,
        },
      ],
      decisions: [{ id: 'D1', question: 'Which store?', default: 'A file store', state: 'open' }],
      exclusiveOrder: [{ file: '.architecture/manifest.yaml', lanes: ['A1', 'A2'] }],
    });
  });

  it('never mutates or aliases input', () => {
    const before = structuredClone(VALID);
    const result = parseLanePlanSidecar(VALID);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(VALID).toEqual(before);
    expect(result.sidecar.lanes).not.toBe(VALID.lanes);
    expect(result.sidecar.lanes[0]).not.toBe(VALID.lanes[0]);
    expect(result.sidecar.lanes[0].packages).not.toBe(VALID.lanes[0].packages);
    expect(result.sidecar.lanes[0].sharedFiles).not.toBe(VALID.lanes[0].sharedFiles);
    expect(result.sidecar.decisions).not.toBe(VALID.decisions);
    expect(result.sidecar.exclusiveOrder).not.toBe(VALID.exclusiveOrder);
  });

  it('refuses unknown root, lane and mergedPr keys', () => {
    expect(refusedErrors({ ...VALID, extraRoot: 1 })).toEqual(['sidecar: unknown key']);
    expect(refusedErrors(withLane(1, { extraLane: 1 }))).toEqual(['lanes[1]: unknown key']);
    const withPrKey = cloneValid();
    const pr = (withPrKey.lanes as Record<string, unknown>[])[2].mergedPr as Record<string, unknown>;
    pr.extraPr = 1;
    expect(refusedErrors(withPrKey)).toEqual(['lanes[2].mergedPr: unknown key']);
  });

  it('refuses a mergedPr repository with control, bidi or other non-name characters', () => {
    for (const repository of ['org/repo\u0000', 'org/\u202erepo', 'org repo', 'org//repo', 'a/b/c', '']) {
      const input = cloneValid();
      ((input.lanes as Record<string, unknown>[])[2].mergedPr as Record<string, unknown>).repository = repository;
      expect(refusedErrors(input)).toEqual(['lanes[2].mergedPr.repository: must be a repository name']);
    }
  });

  it('reports missing required keys in table order', () => {
    const withoutPlanIdAndLanes = cloneValid();
    delete (withoutPlanIdAndLanes as Record<string, unknown>).planId;
    delete (withoutPlanIdAndLanes as Record<string, unknown>).lanes;
    expect(refusedErrors(withoutPlanIdAndLanes)).toEqual([
      'sidecar.planId: required',
      'sidecar.lanes: required',
    ]);
  });

  it.each([
    [{ ...VALID, schemaVersion: 2 }, ['sidecar.schemaVersion: must be 1']],
    [{ ...VALID, revision: 0 }, ['sidecar.revision: must be a positive integer']],
    [{ ...VALID, revision: 1.5 }, ['sidecar.revision: must be a positive integer']],
    [{ ...VALID, revision: '3' }, ['sidecar.revision: must be a positive integer']],
    [withLane(0, { tier: 3 }), ['lanes[0].tier: must be 0, 1 or 2']],
    [withLane(0, { status: 'paused' }), ['lanes[0].status: must be one of planned, deferred, dropped']],
    [withDecisionState('maybe'), ['decisions[0].state: must be one of open, decided']],
    [{ ...VALID, lanes: [] }, ['sidecar.lanes: must not be empty']],
    [withLane(0, { packages: [] }), ['lanes[0].packages: must not be empty']],
    [withLane(0, { packages: ['Work_Execution'] }), ['lanes[0].packages[0]: must be a package name']],
  ])('refuses types and enums %j as %j', (input, expected) => {
    expect(refusedErrors(input)).toEqual(expected);
  });

  it.each([
    ['\n'],
    ['\u0007'],
    ['\u202e'],
    ['   '],
    ['x'.repeat(301)],
  ])('refuses scope %j', (scope) => {
    expect(refusedErrors(withLane(0, { scope }))).toEqual([
      'lanes[0].scope: must be plain text of at most 300 bytes',
    ]);
  });

  it('accepts a 300-byte scope and refuses a 301-byte one', () => {
    expect(parseLanePlanSidecar(withLane(0, { scope: 'é'.repeat(150) })).ok).toBe(true);
    expect(refusedErrors(withLane(0, { scope: 'é'.repeat(151) }))).toEqual([
      'lanes[0].scope: must be plain text of at most 300 bytes',
    ]);
  });

  it.each([
    ['/etc/x'],
    ['a/../b'],
    ['a//b'],
    ['./a'],
    ['a\\b'],
    ['a b'],
  ])('refuses doc %j', (doc) => {
    expect(refusedErrors({ ...VALID, doc })).toEqual(['sidecar.doc: must be a relative path']);
  });

  it('accepts a relative brief', () => {
    expect(parseLanePlanSidecar(withLane(1, { brief: '.lane/brief.md' })).ok).toBe(true);
  });

  it('refuses secret-shaped strings from both registries without echoing the value', () => {
    const scopeErrors = refusedErrors(withLane(0, { scope: fakeSecretShape() }));
    expect(scopeErrors).toEqual(['lanes[0].scope: contains a secret-shaped value and was refused']);
    expect(scopeErrors.join('\n')).not.toContain(fakeSecretShape());

    expect(refusedErrors({
      ...VALID,
      decisions: [{ id: 'D1', question: fakeSecretShape(), default: 'A file store', state: 'open' }],
    })).toEqual(['decisions[0].question: contains a secret-shaped value and was refused']);

    expect(refusedErrors(withLane(1, { after: [fakeSecretShape()] }))).toEqual([
      'lanes[1].after[0]: contains a secret-shaped value and was refused',
    ]);

    const githubPat = `github${'_pat_'}${'A'.repeat(24)}`;
    expect(refusedErrors(withLane(0, { scope: githubPat }))).toEqual([
      'lanes[0].scope: contains a secret-shaped value and was refused',
    ]);
    expect(parseLanePlanSidecar(withLane(0, { scope: 'plain scope' })).ok).toBe(true);
  });

  it.each([
    ['a/b/c/d'],
    [''],
    ['/A1'],
    ['A1/'],
  ])('refuses malformed after %j', (afterEntry) => {
    expect(refusedErrors(withLane(1, { after: [afterEntry] }))).toEqual([
      'lanes[1].after[0]: must be <laneId>, <planId>/<laneId> or <projectId>/<planId>/<laneId>',
    ]);
  });

  it('refuses a repeated after reference', () => {
    expect(refusedErrors(withLane(1, { after: ['A1', 'A1'] }))).toEqual([
      'lanes[1].after[1]: is a duplicate',
    ]);
  });

  it('accepts same-plan after forms resolving to A1', () => {
    for (const form of ['2026-10-27_example/A1', 'example-project/2026-10-27_example/A1']) {
      const result = parseLanePlanSidecar(withLane(1, { after: [form] }));
      expect(result.ok).toBe(true);
      if (!result.ok) return;
      expect(result.sidecar.lanes[1].after).toEqual([
        { projectId: 'example-project', planId: '2026-10-27_example', laneId: 'A1' },
      ]);
    }
  });

  it('refuses an after that names its own lane', () => {
    expect(refusedErrors(withLane(1, { after: ['A2'] }))).toEqual([
      'lanes[1].after[0]: names its own lane',
    ]);
  });

  it('refuses an after that names no lane in this plan', () => {
    expect(refusedErrors(withLane(1, { after: ['A9'] }))).toEqual([
      'lanes[1].after[0]: names no lane in this plan',
    ]);
  });

  it('accepts an after naming another plan', () => {
    expect(parseLanePlanSidecar(withLane(1, { after: ['other-plan/A9'] })).ok).toBe(true);
  });

  it('refuses a repeated lane id', () => {
    const twoLanes: Record<string, unknown> = {
      schemaVersion: 1,
      projectId: 'example-project',
      planId: '2026-10-27_example',
      revision: 1,
      doc: 'docs/planning/2026-10-27_example-plan.md',
      lanes: [
        { laneId: 'A1', scope: 'One', packages: ['work-execution'], tier: 2, after: [] },
        { laneId: 'A1', scope: 'Two', packages: ['work-execution'], tier: 2, after: [] },
      ],
    };
    expect(refusedErrors(twoLanes)).toEqual(['lanes[1].laneId: is a duplicate']);
  });

  it('refuses renamedFrom naming its own lane', () => {
    expect(refusedErrors(withLane(1, { renamedFrom: 'A2' }))).toEqual([
      'lanes[1].renamedFrom: names its own lane',
    ]);
  });

  it('refuses renamedFrom naming a current lane', () => {
    expect(refusedErrors(withLane(1, { renamedFrom: 'A1' }))).toEqual([
      'lanes[1].renamedFrom: names a current lane',
    ]);
  });

  it('refuses a lane decision naming no decision in this plan', () => {
    expect(refusedErrors(withLane(0, { decisions: ['D9'] }))).toEqual([
      'lanes[0].decisions[0]: names no decision in this plan',
    ]);
  });

  it('refuses a repeated decision id', () => {
    const copy = cloneValid();
    (copy.decisions as Record<string, unknown>[]).push({ id: 'D1', question: 'Q?', default: 'D', state: 'open' });
    expect(refusedErrors(copy)).toEqual(['decisions[1].id: is a duplicate']);
  });

  it('refuses a repeated mergedPr', () => {
    const copy = cloneValid();
    (copy.lanes as Record<string, unknown>[])[0].mergedPr = { repository: 'example-org/example-repo', number: 251 };
    expect(refusedErrors(copy)).toEqual(['lanes[2].mergedPr: is a duplicate']);
  });

  it('refuses an exclusiveOrder with one lane and a lane not in the plan', () => {
    expect(refusedErrors({ ...VALID, exclusiveOrder: [{ file: '.architecture/manifest.yaml', lanes: ['A1'] }] }))
      .toEqual(['exclusiveOrder[0].lanes: must name at least two lanes']);
    expect(refusedErrors({ ...VALID, exclusiveOrder: [{ file: '.architecture/manifest.yaml', lanes: ['A1', 'A9'] }] }))
      .toEqual(['exclusiveOrder[0].lanes[1]: names no lane in this plan']);
  });

  it('refuses a repeated exclusiveOrder file', () => {
    const copy = cloneValid();
    (copy.exclusiveOrder as Record<string, unknown>[]).push({ file: '.architecture/manifest.yaml', lanes: ['A2', 'A3'] });
    expect(refusedErrors(copy)).toEqual(['exclusiveOrder[1].file: is a duplicate']);
  });

  it('refuses too many lanes and too many after entries', () => {
    const manyLanes: Record<string, unknown> = {
      schemaVersion: 1,
      projectId: 'example-project',
      planId: '2026-10-27_example',
      revision: 3,
      doc: 'docs/planning/2026-10-27_example-plan.md',
      lanes: [],
    };
    const manyLanesList = manyLanes.lanes as unknown[];
    for (let index = 0; index < 301; index += 1) {
      manyLanesList.push({ laneId: `L${index}`, scope: 'S', packages: ['work-execution'], tier: 2, after: [] });
    }
    expect(refusedErrors(manyLanes)).toEqual(['sidecar.lanes: has too many entries']);

    const manyAfter = withLane(0, { after: Array(33).fill('A2') });
    expect(refusedErrors(manyAfter)).toEqual(['lanes[0].after: has too many entries']);
  });

  it('caps errors at 50 with a trailing marker', () => {
    const copy: Record<string, unknown> = {
      schemaVersion: 1,
      projectId: 'example-project',
      planId: '2026-10-27_example',
      revision: 3,
      doc: 'docs/planning/2026-10-27_example-plan.md',
      lanes: [],
    };
    const lanesList = copy.lanes as unknown[];
    for (let index = 0; index < 60; index += 1) {
      lanesList.push({ laneId: `L${index}`, scope: 'x'.repeat(301), packages: ['work-execution'], tier: 2, after: [] });
    }
    const errors = refusedErrors(copy);
    expect(errors).toHaveLength(50);
    expect(errors[49]).toBe('sidecar: more errors not shown');
    expect(errors.slice(0, 49).every((error) => error.endsWith('scope: must be plain text of at most 300 bytes'))).toBe(true);
  });

  it('handles hostile input without throwing or running getters', () => {
    let getterCalls = 0;
    const laneWithGetter = {
      get laneId() {
        getterCalls += 1;
        return 'A1';
      },
      scope: 'Records',
      packages: ['work-execution'],
      tier: 2,
      after: [],
    };
    const withHostileLane = cloneValid();
    (withHostileLane.lanes as unknown[])[1] = laneWithGetter;
    const getterResult = parseLanePlanSidecar(withHostileLane);
    expect(getterResult.ok).toBe(false);
    expect(getterCalls).toBe(0);

    const withProxyLane = cloneValid();
    (withProxyLane.lanes as unknown[])[1] = new Proxy({}, { ownKeys() { throw new Error('boom'); } });
    expect(parseLanePlanSidecar(withProxyLane).ok).toBe(false);

    const withCustomProto = cloneValid();
    (withCustomProto.lanes as unknown[])[1] = Object.create({ laneId: 'A1' });
    expect(parseLanePlanSidecar(withCustomProto).ok).toBe(false);

    expect(refusedErrors(null)).toEqual(['sidecar: must be an object']);
    expect(refusedErrors([])).toEqual(['sidecar: must be an object']);
    expect(refusedErrors('x')).toEqual(['sidecar: must be an object']);
  });

  it('produces canonical JSON independent of key order and defaults', () => {
    const result = parseLanePlanSidecar(VALID);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const canonical = canonicalLanePlanSidecarJson(result.sidecar);
    expect(canonical.startsWith('{"schemaVersion":1,"projectId":"example-project","planId":"2026-10-27_example","revision":3,')).toBe(true);
    const reversedResult = parseLanePlanSidecar(reversedSpelledOut());
    expect(reversedResult.ok).toBe(true);
    if (!reversedResult.ok) return;
    expect(canonical).toBe(canonicalLanePlanSidecarJson(reversedResult.sidecar));
    expect(canonicalLanePlanSidecarJson({ ...result.sidecar, revision: 4 })).not.toBe(canonical);
  });
});

function withDecisionState(state: string): unknown {
  const copy = cloneValid();
  const decisions = copy.decisions as Record<string, unknown>[];
  decisions[0].state = state;
  return copy;
}

function reversedSpelledOut(): unknown {
  return {
    exclusiveOrder: [{ lanes: ['A1', 'A2'], file: '.architecture/manifest.yaml' }],
    decisions: [{ state: 'open', default: 'A file store', question: 'Which store?', id: 'D1' }],
    lanes: [
      {
        mergedPr: null,
        brief: null,
        status: 'planned',
        decisions: ['D1'],
        after: [],
        tier: 2,
        sharedFiles: ['.architecture/manifest.yaml'],
        packages: ['work-execution'],
        scope: 'Records',
        renamedFrom: null,
        laneId: 'A1',
      },
      {
        mergedPr: null,
        brief: '.lane/brief-a2.md',
        status: 'planned',
        decisions: [],
        after: ['A1', 'other-plan/B1', 'other-project/third-plan/C1'],
        tier: 2,
        sharedFiles: [],
        packages: ['work-execution'],
        scope: 'Stores',
        renamedFrom: 'A-two',
        laneId: 'A2',
      },
      {
        mergedPr: { number: 251, repository: 'example-org/example-repo' },
        brief: null,
        status: 'dropped',
        decisions: [],
        after: [],
        tier: 0,
        sharedFiles: [],
        packages: ['docs'],
        scope: 'Docs',
        renamedFrom: null,
        laneId: 'A3',
      },
    ],
    doc: 'docs/planning/2026-10-27_example-plan.md',
    revision: 3,
    planId: '2026-10-27_example',
    projectId: 'example-project',
    schemaVersion: 1,
  };
}

const PRE_PV1_CANONICAL = '{"schemaVersion":1,"projectId":"example-project","planId":"2026-10-27_example","revision":3,"doc":"docs/planning/2026-10-27_example-plan.md","lanes":[{"laneId":"A1","renamedFrom":null,"scope":"Records","packages":["work-execution"],"sharedFiles":[".architecture/manifest.yaml"],"tier":2,"after":[],"decisions":["D1"],"status":"planned","brief":null,"mergedPr":null},{"laneId":"A2","renamedFrom":"A-two","scope":"Stores","packages":["work-execution"],"sharedFiles":[],"tier":2,"after":[{"projectId":"example-project","planId":"2026-10-27_example","laneId":"A1"},{"projectId":"example-project","planId":"other-plan","laneId":"B1"},{"projectId":"other-project","planId":"third-plan","laneId":"C1"}],"decisions":[],"status":"planned","brief":".lane/brief-a2.md","mergedPr":null},{"laneId":"A3","renamedFrom":null,"scope":"Docs","packages":["docs"],"sharedFiles":[],"tier":0,"after":[],"decisions":[],"status":"dropped","brief":null,"mergedPr":{"repository":"example-org/example-repo","number":251}}],"decisions":[{"id":"D1","question":"Which store?","default":"A file store","state":"open"}],"exclusiveOrder":[{"file":".architecture/manifest.yaml","lanes":["A1","A2"]}]}';

function withFeatureSet(featureSet: unknown): Record<string, unknown> {
  return { ...cloneValid(), featureSet };
}

describe('featureSet and rollupOf (PV1)', () => {
  it('accepts a featureSet and a rollupOf lane and normalises both', () => {
    const input = withFeatureSet({ id: 'feature-1', title: 'Progress view' });
    (input.lanes as Record<string, unknown>[])[0].rollupOf = true;
    (input.lanes as Record<string, unknown>[])[1].rollupOf = false;
    const result = parseLanePlanSidecar(input);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.sidecar.featureSet).toEqual({ id: 'feature-1', title: 'Progress view' });
    expect(result.sidecar.lanes.map((lane) => lane.rollupOf)).toEqual([true, false, false]);
  });

  it('normalises an omitted or null featureSet to null and an omitted rollupOf to false', () => {
    for (const input of [cloneValid(), withFeatureSet(null)]) {
      const result = parseLanePlanSidecar(input);
      expect(result.ok).toBe(true);
      if (!result.ok) return;
      expect(result.sidecar.featureSet).toBeNull();
      expect(result.sidecar.lanes.every((lane) => lane.rollupOf === false)).toBe(true);
    }
  });

  it('keeps the exact pre-PV1 canonical JSON when featureSet and rollupOf are absent, null or false', () => {
    const explicit = withFeatureSet(null);
    for (const lane of explicit.lanes as Record<string, unknown>[]) {
      lane.rollupOf = false;
    }
    for (const input of [cloneValid(), explicit]) {
      const result = parseLanePlanSidecar(input);
      expect(result.ok).toBe(true);
      if (!result.ok) return;
      expect(canonicalLanePlanSidecarJson(result.sidecar)).toBe(PRE_PV1_CANONICAL);
    }
  });

  it('emits featureSet right after doc and rollupOf last on a lane, independent of input key order', () => {
    const input = withFeatureSet({ title: 'Progress view', id: 'feature-1' });
    (input.lanes as Record<string, unknown>[])[2].rollupOf = true;
    const result = parseLanePlanSidecar(input);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const canonical = canonicalLanePlanSidecarJson(result.sidecar);
    expect(canonical).not.toBe(PRE_PV1_CANONICAL);
    expect(canonical).toContain(
      '"doc":"docs/planning/2026-10-27_example-plan.md","featureSet":{"id":"feature-1","title":"Progress view"},"lanes":[',
    );
    expect(canonical).toContain('"mergedPr":{"repository":"example-org/example-repo","number":251},"rollupOf":true}');
    expect(canonical.split('"rollupOf"').length - 1).toBe(1);
    const reordered = { featureSet: { id: 'feature-1', title: 'Progress view' }, ...input };
    const again = parseLanePlanSidecar(reordered);
    expect(again.ok).toBe(true);
    if (!again.ok) return;
    expect(canonicalLanePlanSidecarJson(again.sidecar)).toBe(canonical);
  });

  it('a featureSet alone changes the canonical JSON, and rollupOf changes it only inside a feature set', () => {
    const onlyFeature = parseLanePlanSidecar(withFeatureSet({ id: 'f', title: 'T' }));
    const featureAndRollup = withFeatureSet({ id: 'f', title: 'T' });
    (featureAndRollup.lanes as Record<string, unknown>[])[0].rollupOf = true;
    const both = parseLanePlanSidecar(featureAndRollup);
    expect(onlyFeature.ok && both.ok).toBe(true);
    if (!onlyFeature.ok || !both.ok) return;
    expect(canonicalLanePlanSidecarJson(onlyFeature.sidecar)).not.toBe(PRE_PV1_CANONICAL);
    expect(canonicalLanePlanSidecarJson(both.sidecar)).not.toBe(canonicalLanePlanSidecarJson(onlyFeature.sidecar));
  });

  it('a rollupOf lane in a plan with no featureSet keeps rollupOf true but omits it from the canonical JSON', () => {
    const result = parseLanePlanSidecar(withLane(0, { rollupOf: true }));
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.sidecar.featureSet).toBeNull();
    expect(result.sidecar.lanes[0].rollupOf).toBe(true);
    expect(canonicalLanePlanSidecarJson(result.sidecar)).toBe(PRE_PV1_CANONICAL);
  });

  it('refuses constructor, prototype and non-enumerable featureSet keys and a getter-backed title', () => {
    const constructorKeyed = JSON.parse('{"id":"f","title":"T","constructor":1}') as unknown;
    expect(refusedErrors(withFeatureSet(constructorKeyed))).toEqual(['sidecar.featureSet: unknown key']);
    const prototypeKeyed = JSON.parse('{"id":"f","title":"T","prototype":1}') as unknown;
    expect(refusedErrors(withFeatureSet(prototypeKeyed))).toEqual(['sidecar.featureSet: unknown key']);
    const hidden = { id: 'f', title: 'T' };
    Object.defineProperty(hidden, 'extra', { value: 1, enumerable: false });
    expect(refusedErrors(withFeatureSet(hidden))).toEqual(['sidecar.featureSet: unknown key']);
    const nonEnumerableTitle = { id: 'f' };
    Object.defineProperty(nonEnumerableTitle, 'title', { value: 'T', enumerable: false });
    expect(refusedErrors(withFeatureSet(nonEnumerableTitle)).length).toBeGreaterThan(0);
    let getterCalls = 0;
    const titleGetter = {
      id: 'f',
      get title() {
        getterCalls += 1;
        return 'T';
      },
    };
    expect(refusedErrors(withFeatureSet(titleGetter))).toEqual(['sidecar.featureSet.title: must be a string']);
    expect(getterCalls).toBe(0);
  });

  it.each([
    ['a string', 'x'],
    ['a number', 123],
    ['an array', []],
    ['undefined', undefined],
    ['a non-plain prototype', Object.create({ id: 'f', title: 'T' })],
  ])('refuses a featureSet that is %s as not an object', (_name, value) => {
    expect(refusedErrors(withFeatureSet(value))).toEqual(['sidecar.featureSet: must be an object']);
  });

  it('refuses featureSet unknown, missing and prototype-polluting keys', () => {
    expect(refusedErrors(withFeatureSet({ id: 'f', title: 'T', extra: 1 }))).toEqual(['sidecar.featureSet: unknown key']);
    expect(refusedErrors(withFeatureSet({ id: 'f' }))).toEqual(['sidecar.featureSet.title: required']);
    expect(refusedErrors(withFeatureSet({ title: 'T' }))).toEqual(['sidecar.featureSet.id: required']);
    const polluted = JSON.parse('{"id":"f","title":"T","__proto__":{"x":1}}') as unknown;
    expect(refusedErrors(withFeatureSet(polluted))).toEqual(['sidecar.featureSet: unknown key']);
    const symbolKeyed: Record<string | symbol, unknown> = { id: 'f', title: 'T' };
    symbolKeyed[Symbol('s')] = 1;
    expect(refusedErrors(withFeatureSet(symbolKeyed))).toEqual(['sidecar.featureSet: unknown key']);
  });

  it('refuses a getter-backed featureSet field and a throwing Proxy without running the accessor', () => {
    let getterCalls = 0;
    const withGetter = {
      get id() {
        getterCalls += 1;
        return 'f';
      },
      title: 'T',
    };
    const getterErrors = refusedErrors(withFeatureSet(withGetter));
    expect(getterErrors).toEqual(['sidecar.featureSet.id: must be a string']);
    expect(getterCalls).toBe(0);
    const proxy = new Proxy({}, { ownKeys() { throw new Error('boom'); } });
    expect(refusedErrors(withFeatureSet(proxy))).toEqual(['sidecar: input could not be read']);
    let outerGetterCalls = 0;
    const outer = cloneValid();
    Object.defineProperty(outer, 'featureSet', {
      enumerable: true,
      get() {
        outerGetterCalls += 1;
        return { id: 'f', title: 'T' };
      },
    });
    expect(refusedErrors(outer)).toEqual(['sidecar.featureSet: must be an object']);
    expect(outerGetterCalls).toBe(0);
  });

  it.each([
    [1, 'sidecar.featureSet.id: must be a string'],
    ['', 'sidecar.featureSet.id: must be a feature set id'],
    ['-lead', 'sidecar.featureSet.id: must be a feature set id'],
    ['has/slash', 'sidecar.featureSet.id: must be a feature set id'],
    ['a'.repeat(65), 'sidecar.featureSet.id: must be a feature set id'],
    [fakeSecretShape(), 'sidecar.featureSet.id: contains a secret-shaped value and was refused'],
  ])('refuses featureSet id %j as %s', (id, expected) => {
    const errors = refusedErrors(withFeatureSet({ id, title: 'T' }));
    expect(errors).toEqual([expected]);
    expect(errors.join('')).not.toContain(fakeSecretShape());
  });

  it.each([
    [1, 'sidecar.featureSet.title: must be a string'],
    ['', 'sidecar.featureSet.title: must be plain text of at most 120 bytes'],
    ['   ', 'sidecar.featureSet.title: must be plain text of at most 120 bytes'],
    ['x'.repeat(121), 'sidecar.featureSet.title: must be plain text of at most 120 bytes'],
    ['a\nb', 'sidecar.featureSet.title: must be plain text of at most 120 bytes'],
    ['a\u0007b', 'sidecar.featureSet.title: must be plain text of at most 120 bytes'],
    ['a\u202eb', 'sidecar.featureSet.title: must be plain text of at most 120 bytes'],
    [fakeSecretShape(), 'sidecar.featureSet.title: contains a secret-shaped value and was refused'],
  ])('refuses featureSet title %j as %s', (title, expected) => {
    const errors = refusedErrors(withFeatureSet({ id: 'f', title }));
    expect(errors).toEqual([expected]);
    expect(errors.join('')).not.toContain(fakeSecretShape());
  });

  it('accepts a featureSet title of exactly 120 bytes', () => {
    expect(parseLanePlanSidecar(withFeatureSet({ id: 'f', title: 'x'.repeat(120) })).ok).toBe(true);
  });

  it.each([['true'], [1], [null], [{}], [undefined]])('refuses rollupOf %j as not a boolean', (rollupOf) => {
    expect(refusedErrors(withLane(1, { rollupOf }))).toEqual(['lanes[1].rollupOf: must be a boolean']);
  });

  it('refuses a getter-backed rollupOf without running the accessor', () => {
    let getterCalls = 0;
    const lane = {
      laneId: 'A1',
      scope: 'Records',
      packages: ['work-execution'],
      tier: 2,
      after: [],
      get rollupOf() {
        getterCalls += 1;
        return true;
      },
    };
    const input = cloneValid();
    (input.lanes as unknown[])[0] = lane;
    expect(refusedErrors(input)).toEqual(['lanes[0].rollupOf: must be a boolean']);
    expect(getterCalls).toBe(0);
  });

  it('exposes the PV1 runtime exports from the package domain barrel', () => {
    expect(barrel.PLAN_FEATURE_SET_ID_PATTERN.test('feature-1')).toBe(true);
    expect(barrel.PLAN_FEATURE_SET_ID_PATTERN.test('bad/id')).toBe(false);
    expect(barrel.LANE_PLAN_LIMITS.featureSetTitleBytes).toBe(120);
    expect(typeof barrel.parseLanePlanSidecar).toBe('function');
    expect(typeof barrel.LanePlan.create).toBe('function');
    expect(typeof barrel.PlannedLane.create).toBe('function');
  });
});

describe('parseLanePlanSidecar list length', () => {
  it('an overlong list is refused without being copied', () => {
    let reads = 0;
    const entries = new Proxy(new Array<unknown>(1_000_000), {
      getOwnPropertyDescriptor(target, key) {
        if (key !== 'length') reads += 1;
        return Reflect.getOwnPropertyDescriptor(target, key);
      },
    });
    expect(refusedErrors({ ...cloneValid(), lanes: entries })).toEqual(['sidecar.lanes: has too many entries']);
    expect(reads).toBe(LANE_PLAN_LIMITS.lanes + 1);
  });

  it('a list at its limit is accepted', () => {
    const packages = Array.from({ length: LANE_PLAN_LIMITS.packages }, (_, index) => `package-${index}`);
    const result = parseLanePlanSidecar(withLane(0, { packages }));
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.sidecar.lanes[0].packages).toEqual(packages);
  });
});
