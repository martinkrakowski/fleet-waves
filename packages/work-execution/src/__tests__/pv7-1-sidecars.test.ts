// PV7-1: the twelve on-disk `<plan>.workbook.json` sidecars of `docs/planning/`
// parse into typed, normalized sidecars, each with a valid feature set and a `doc`
// path that exists on disk, and no pull request is linked to two lanes across the
// set. Only these on-disk and duplicate-`mergedPr` assertions live here; the
// parser's general rules are covered by
// `packages/work-execution/src/domain/__tests__/lane-plan-sidecar.test.ts`.
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { describe, expect, it } from 'vitest';

import {
  PLAN_FEATURE_SET_ID_PATTERN,
  type LanePlanSidecar,
  type PlanPullRequestRef,
} from '../domain/lane-plan-records.js';
import { parseLanePlanSidecar } from '../domain/lane-plan-sidecar.js';

const REPO_ROOT = fileURLToPath(new URL('../../../../', import.meta.url));

/** The twelve sidecar files of PV7-1, beside their markdown plans. */
const SIDECAR_PATHS = [
  'docs/planning/2026-10-27_work-board.workbook.json',
  'docs/planning/2026-10-27_waits-for-view.workbook.json',
  'docs/planning/2026-10-28_owner-todo-section.workbook.json',
  'docs/planning/2026-11-02_feature-progress-view.workbook.json',
  'docs/planning/2026-10-27_conductor.workbook.json',
  'docs/planning/2026-10-31_conductor-visualizer.workbook.json',
  'docs/planning/2026-10-27_web-ui-interactivity.workbook.json',
  'docs/planning/2026-10-18_orchestrator-interaction.workbook.json',
  'docs/planning/2026-10-27_mcp-tooling.workbook.json',
  'docs/planning/2026-10-24_live-updates-and-state-resilience.workbook.json',
  'docs/planning/2026-10-30_tier2-speed.workbook.json',
  'docs/planning/2026-10-28_lane-pipeline-speed.workbook.json',
] as const;

function readOnDiskSidecar(relativePath: string): LanePlanSidecar {
  const raw = readFileSync(join(REPO_ROOT, relativePath), 'utf8');
  const parsed = parseLanePlanSidecar(JSON.parse(raw) as unknown);
  if (!parsed.ok) {
    throw new Error(`${relativePath}: ${parsed.errors.join('; ')}`);
  }
  return parsed.sidecar;
}

/**
 * The cross-sidecar uniqueness check for `mergedPr`: every `(repository, number)`
 * names at most one lane across the whole set. It reports every duplicate and
 * never drops or overwrites an entry: the returned list names each offending
 * pair with both sidecar paths that claim it.
 */
function findDuplicateMergedPr(
  sidecars: readonly { readonly path: string; readonly sidecar: LanePlanSidecar }[],
): readonly { readonly pr: PlanPullRequestRef; readonly paths: readonly string[] }[] {
  const seen = new Map<string, string[]>();
  for (const { path, sidecar } of sidecars) {
    for (const lane of sidecar.lanes) {
      if (lane.mergedPr === null) {
        continue;
      }
      const key = `${lane.mergedPr.repository}|${lane.mergedPr.number}`;
      const paths = seen.get(key);
      if (paths === undefined) {
        seen.set(key, [path]);
      } else {
        paths.push(path);
      }
    }
  }
  const duplicates: { pr: PlanPullRequestRef; paths: string[] }[] = [];
  for (const [key, paths] of seen) {
    if (paths.length > 1) {
      const [repository, number] = key.split('|');
      duplicates.push({ pr: { repository, number: Number(number) }, paths: [...paths] });
    }
  }
  return duplicates;
}

describe('pv7-1 on-disk plan sidecars', () => {
  const sidecarPaths = SIDECAR_PATHS.map((path) => ({
    path,
    sidecar: readOnDiskSidecar(path),
  }));

  it('every sidecar file exists and parses into a normalized sidecar', () => {
    for (const { path, sidecar } of sidecarPaths) {
      expect(existsSync(join(REPO_ROOT, path)), path).toBe(true);
      expect(sidecar.schemaVersion, path).toBe(1);
      expect(sidecar.projectId, path).toBe('fleet-v2');
      expect(sidecar.lanes.length, path).toBeGreaterThan(0);
      expect(sidecar.revision, path).toBeGreaterThanOrEqual(1);
    }
  });

  it('every sidecar carries a valid feature set', () => {
    for (const { path, sidecar } of sidecarPaths) {
      expect(sidecar.featureSet, path).not.toBeNull();
      const featureSet = sidecar.featureSet as NonNullable<LanePlanSidecar['featureSet']>;
      expect(PLAN_FEATURE_SET_ID_PATTERN.test(featureSet.id), path).toBe(true);
      expect(featureSet.title.trim().length, path).toBeGreaterThan(0);
    }
  });

  it('every sidecar doc path exists on disk', () => {
    for (const { path, sidecar } of sidecarPaths) {
      expect(existsSync(join(REPO_ROOT, sidecar.doc)), `${path} -> ${sidecar.doc}`).toBe(true);
    }
  });

  it('no pull request is linked to two lanes across the sidecars', () => {
    expect(findDuplicateMergedPr(sidecarPaths)).toEqual([]);
  });

  it('refuses a duplicate mergedPr across sidecars instead of overwriting or dropping an entry', () => {
    // Two synthetic carriers claiming the same pull request: the check must
    // name the duplicate and keep both claiming paths, so one PR can never
    // silently link to two lanes.
    const duplicateCarriers = [
      {
        path: 'docs/planning/2026-10-27_work-board.workbook.json',
        sidecar: {
          ...sidecarPaths[0].sidecar,
          lanes: [
            { ...sidecarPaths[0].sidecar.lanes[0], mergedPr: { repository: 'example/repo', number: 1 } },
          ],
        },
      },
      {
        path: 'docs/planning/2026-10-27_waits-for-view.workbook.json',
        sidecar: {
          ...sidecarPaths[1].sidecar,
          lanes: [
            { ...sidecarPaths[1].sidecar.lanes[0], mergedPr: { repository: 'example/repo', number: 1 } },
          ],
        },
      },
    ];
    const duplicates = findDuplicateMergedPr(duplicateCarriers);
    expect(duplicates).toHaveLength(1);
    expect(duplicates[0].pr).toEqual({ repository: 'example/repo', number: 1 });
    expect(duplicates[0].paths).toHaveLength(2);
    expect(new Set(duplicates[0].paths).size).toBe(2);
  });
});
