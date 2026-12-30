// Command line repository lookups accept either declared repository name.
/**
 * The four policy lookups (`conductor land adopt`'s adoption gate, the
 * premerge attestation's CI rule, `merge decide`'s repository ref and the
 * day-coverage reader's shadow entry) all find a repository's entry under
 * either of the declared repository names, through the one shared
 * `findMergeRepository` rule. Each lookup is driven at its smallest exported
 * seam over a fake runtime or a plain list; no file, forge or network is
 * touched, and no second parser is added — the installation text is decoded
 * once by its owning reader, so these tests feed already-decoded records.
 */

import { describe, expect, it, vi } from 'vitest';

import type { FleetCliRuntime } from '../composition.js';
import { findShadowGrantRepositoryEntry } from '../composition.js';
import { attestationCiRule } from '../conductor-premerge-attest.js';
import { landCommand, type LandCommandDeps } from '../conductor-land.js';
import type { CliIo } from '../index.js';
import { mergeCommands } from '../merge.js';

const OWNER = 'martinkrakowski';
const EARLIER_REPO = 'fleet-v2';
const CURRENT_REPO = 'fleet-waves';
const HEAD = 'a'.repeat(40);
const NOW = '2026-12-12T11:00:00.000Z';

interface CapturedIo extends CliIo {
  readonly out: string[];
  readonly err: string[];
}

function captureIo(): CapturedIo {
  const out: string[] = [];
  const err: string[] = [];
  return { out, err, stdout: (text) => void out.push(text), stderr: (text) => void err.push(text) };
}

/** One resolved merge-policy entry as the owning reader already decoded it. */
interface TestEntry {
  readonly owner: string;
  readonly repo: string;
  readonly projectId: string;
  readonly shadow: boolean;
  readonly unattended: boolean;
  readonly requiredContexts: readonly string[];
  readonly updateBranch: undefined;
  readonly macosProcedure: undefined;
  readonly maxAttempts: undefined;
  readonly checksGraceMinutes: number;
  readonly veto: { readonly mode: string; readonly holdConfidence: number };
  readonly landAdoption?: string;
  readonly premergePosterLogin?: string;
}

function entry(owner: string, repo: string, extra: Partial<TestEntry> = {}): TestEntry {
  return {
    owner,
    repo,
    projectId: 'proj-example',
    shadow: true,
    unattended: true,
    requiredContexts: ['gate'],
    updateBranch: undefined,
    macosProcedure: undefined,
    maxAttempts: undefined,
    checksGraceMinutes: 5,
    veto: { mode: 'off', holdConfidence: 0 },
    ...extra,
  };
}

/** A runtime whose forge section names the repository under its current name. */
function makeRuntime(repositories: readonly TestEntry[]): FleetCliRuntime {
  return {
    installation: { forge: { mode: 'github', owner: OWNER, repo: CURRENT_REPO } },
    daemon: {
      mergePolicy: { readMergePolicy: async () => ({ outcome: 'known', policyRevision: 'r', repositories, daemon: {} }) },
    },
    conductor: { halt: { read: async () => ({ state: 'clear', record: null }) } },
  } as unknown as FleetCliRuntime;
}

function fakeDeps(): LandCommandDeps {
  return {
    meta: { read: async () => ({ outcome: 'found', meta: { labels: ['tier:2'], isDraft: false, headBranch: 'helper/x', baseBranch: 'main', isForkPullRequest: false } }) },
    receipt: { read: async () => ({ outcome: 'found', headLinePresent: true, receiptDigest: 'c'.repeat(64), receiptKind: 'luna-review', receiptModelFamily: 'family-x' }) },
    carry: { read: async () => ({ outcome: 'found', reviewedHeadOid: HEAD, carry: 'reviewed-head', reviewedPaths: ['src/a.ts'] }) },
    readRestrictedPaths: async () => ['restricted-root'],
    repository: {
      read: async () => ({ status: 'missing' }),
      put: async (request: { record: never }) => ({ outcome: 'saved' as const, record: request.record }),
    } as never,
  };
}

async function runLand(repositories: readonly TestEntry[]): Promise<{ code: number; json: Record<string, unknown> | null }> {
  const io = captureIo();
  const code = await landCommand(
    ['adopt', '--pr', '12', '--tier', '2', '--adopter', 'orchestrator', '--shadow'],
    io,
    makeRuntime(repositories),
    { now: () => NOW, stateDir: '/state-dir-example' },
    fakeDeps(),
  );
  return { code, json: io.out.length > 0 ? (JSON.parse(io.out.join('')) as Record<string, unknown>) : null };
}

/** `merge decide` over a fake runtime: the policy answer plus a captured decide port. */
async function runDecide(
  repositories: readonly TestEntry[],
  repository: string,
): Promise<{ result: unknown; request: unknown }> {
  const decide = vi.fn(async (_request: unknown) => ({ outcome: 'journalled', reasonCode: 'decided', journalKey: 'merge/x' }));
  const runtime = {
    daemon: {
      mergePolicy: { readMergePolicy: async () => ({ outcome: 'known', policyRevision: 'r', repositories, daemon: {} }) },
      decideShadowMerge: { decideShadowMerge: decide },
    },
  } as unknown as FleetCliRuntime;
  const payload = { repository, pullRequest: 7, head: HEAD } as unknown as Parameters<typeof mergeCommands.decide>[0];
  const result = await mergeCommands.decide(payload, runtime);
  const request = decide.mock.calls.length > 0 ? decide.mock.calls[0]?.[0] : undefined;
  return { result, request };
}

describe('repository name lookups', () => {
  it('land finds an entry written under the earlier name', async () => {
    const earlier = entry(OWNER, EARLIER_REPO, { landAdoption: 'shadow' });
    const result = await runLand([earlier]);
    expect(result.code).toBe(0);
    expect(result.json).toEqual({ outcome: 'saved', pullRequest: 12, mode: 'shadow', wrote: true });
  });

  it('attest finds an entry written under the earlier name', async () => {
    const earlier = entry(OWNER, EARLIER_REPO, {
      requiredContexts: ['gate', 'premerge'],
      premergePosterLogin: 'example-poster',
    });
    const rule = await attestationCiRule(makeRuntime([earlier]));
    expect(rule).toEqual({
      mustPass: ['gate'],
      ignorePendingStatus: { context: 'premerge', posterLogin: 'example-poster' },
    });
  });

  it('the merge command matches a reference of the other name', async () => {
    const earlier = entry(OWNER, EARLIER_REPO);
    const { result, request } = await runDecide([earlier], `${OWNER}/${CURRENT_REPO}`);
    expect(result).toEqual({ outcome: 'journalled', reasonCode: 'decided', journalKey: 'merge/x' });
    // The matched ref is the earlier-name entry itself, with its own project id.
    expect(request).toMatchObject({
      repository: { owner: OWNER, repo: EARLIER_REPO },
      projectId: 'proj-example',
      repoDigest: expect.stringMatching(/^[0-9a-f]{12}$/),
    });
  });

  it('the day-coverage entry keeps its shadow filter and accepts either name', () => {
    const earlier = entry(OWNER, EARLIER_REPO);
    const current = entry(OWNER, CURRENT_REPO);
    const repository = { owner: OWNER, repo: CURRENT_REPO };
    expect(findShadowGrantRepositoryEntry([earlier], repository)?.repo).toBe(EARLIER_REPO);
    expect(findShadowGrantRepositoryEntry([earlier, current], repository)?.repo).toBe(CURRENT_REPO);
    // A non-shadow entry under the very same name is not a coverage source.
    const nonShadow = entry(OWNER, CURRENT_REPO, { shadow: false });
    expect(findShadowGrantRepositoryEntry([nonShadow], repository)).toBeUndefined();
  });

  it('picks a shadow earlier entry beside a non-shadow current entry in either order', () => {
    const earlier = entry(OWNER, EARLIER_REPO);
    const nonShadow = entry(OWNER, CURRENT_REPO, { shadow: false });
    const repository = { owner: OWNER, repo: CURRENT_REPO };
    // The shadow filter runs before the name selection: the non-shadow current
    // entry is no coverage source, so the earlier shadow entry is what answers.
    expect(findShadowGrantRepositoryEntry([earlier, nonShadow], repository)?.repo).toBe(EARLIER_REPO);
    expect(findShadowGrantRepositoryEntry([nonShadow, earlier], repository)?.repo).toBe(EARLIER_REPO);
  });

  it('an unlisted repository is still refused', async () => {
    const unlisted = entry('someone-else', 'another-repo', { landAdoption: 'shadow' });
    const repository = { owner: OWNER, repo: CURRENT_REPO };

    const land = await runLand([unlisted]);
    expect(land.code).toBe(1);
    expect(land.json).toEqual({ outcome: 'refused', reason: 'land-adoption-off', wrote: false });

    expect(await attestationCiRule(makeRuntime([unlisted]))).toEqual({ mustPass: ['gate'] });

    const decide = await runDecide([unlisted], `${OWNER}/${CURRENT_REPO}`);
    expect(decide.result).toEqual({ outcome: 'refused', reasonCode: 'repository-not-configured', journalKey: null });

    expect(findShadowGrantRepositoryEntry([unlisted], repository)).toBeUndefined();
  });

  it('a look-alike name finds no entry', async () => {
    const lookAlikes = [
      entry('martinkrakowskii', CURRENT_REPO, { landAdoption: 'shadow' }),
      entry(OWNER, 'fleet-wavess', { landAdoption: 'shadow' }),
    ];
    const repository = { owner: OWNER, repo: CURRENT_REPO };

    for (const lookAlike of lookAlikes) {
      const land = await runLand([lookAlike]);
      expect(land.json).toEqual({ outcome: 'refused', reason: 'land-adoption-off', wrote: false });

      expect(await attestationCiRule(makeRuntime([lookAlike]))).toEqual({ mustPass: ['gate'] });

      const decide = await runDecide([lookAlike], `${OWNER}/${CURRENT_REPO}`);
      expect(decide.result).toEqual({ outcome: 'refused', reasonCode: 'repository-not-configured', journalKey: null });

      expect(findShadowGrantRepositoryEntry([lookAlike], repository)).toBeUndefined();
    }
  });

  it('refuses look-alike names of the earlier repository name', async () => {
    const lookAlikes = [
      entry(OWNER, 'fleet-v22', { landAdoption: 'shadow' }),
      entry(`${OWNER}i`, EARLIER_REPO, { landAdoption: 'shadow' }),
    ];
    const repository = { owner: OWNER, repo: CURRENT_REPO };

    for (const lookAlike of lookAlikes) {
      const land = await runLand([lookAlike]);
      expect(land.code).toBe(1);
      expect(land.json).toEqual({ outcome: 'refused', reason: 'land-adoption-off', wrote: false });

      expect(await attestationCiRule(makeRuntime([lookAlike]))).toEqual({ mustPass: ['gate'] });

      const decide = await runDecide([lookAlike], `${OWNER}/${CURRENT_REPO}`);
      expect(decide.result).toEqual({ outcome: 'refused', reasonCode: 'repository-not-configured', journalKey: null });

      expect(findShadowGrantRepositoryEntry([lookAlike], repository)).toBeUndefined();
    }
  });
});
