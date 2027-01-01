import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterAll, describe, expect, it } from 'vitest';

import { loadInstallation } from '../load.js';
import { deriveInstallationModel } from '../model.js';
import { parseInstallation } from '../parse.js';
import type { FleetInstallation } from '../types.js';

/** The review tools a reviewer seat may declare, `claude` included. */
const KNOWN_REVIEWER_TOOLS = ['opencode', 'api', 'grok', 'agy', 'claude'] as const;

const temporaryFolders: string[] = [];

function makeTemporaryFolder(): string {
  const folder = mkdtempSync(join(tmpdir(), 'fleet-reviewer-tool-'));
  temporaryFolders.push(folder);
  return folder;
}

afterAll(() => {
  for (const folder of temporaryFolders) {
    rmSync(folder, { recursive: true, force: true });
  }
});

/**
 * A v1 installation file whose reviewer seat declares `tool` only when one
 * is given, so an omitted tool stays absent on the parsed section.
 */
function v1FileWithReviewer(tool?: unknown): Record<string, unknown> {
  const reviewer: Record<string, unknown> = { agent: 'reviewer', model: 'review-model' };
  if (tool !== undefined) {
    reviewer.tool = tool;
  }
  return {
    schemaVersion: 1,
    runner: { agent: 'implementer', model: 'implementer-model' },
    reviewer,
  };
}

/** The `tool` of the reviewer seat on a derived model. */
function reviewerToolOf(model: {
  readonly seats?: readonly { readonly id: string; readonly tool: string }[];
}): string | undefined {
  return model.seats?.find((seat) => seat.id === 'reviewer')?.tool;
}

describe('reviewer tool claude', () => {
  it('parses a reviewer seat declaring tool claude', () => {
    const result = parseInstallation(v1FileWithReviewer('claude'));
    expect(result.ok).toBe(true);
    if (result.ok) {
      const reviewer = (result.installation as { reviewer?: { tool?: string } }).reviewer;
      expect(reviewer?.tool).toBe('claude');
    }
  });

  it('loads an installation file whose reviewer seat declares tool claude', () => {
    const folder = makeTemporaryFolder();
    const file = join(folder, 'fleet.json');
    writeFileSync(file, JSON.stringify(v1FileWithReviewer('claude')));
    const result = loadInstallation({ file, env: {} });
    expect(result.status).toBe('loaded');
    if (result.status !== 'loaded') {
      return;
    }
    expect(reviewerToolOf(result.model)).toBe('claude');
    expect(result.model.chains?.reviewer).toEqual([{ seatId: 'reviewer' }]);
    expect(result.model.tools).toContain('claude');
  });

  it('accepts every known reviewer tool and keeps it on the model', () => {
    for (const tool of KNOWN_REVIEWER_TOOLS) {
      const result = parseInstallation(v1FileWithReviewer(tool));
      expect(result.ok).toBe(true);
      if (!result.ok) {
        continue;
      }
      const reviewer = (result.installation as { reviewer?: { tool?: string } }).reviewer;
      expect(reviewer?.tool).toBe(tool);
      const outcome = deriveInstallationModel(result.installation);
      expect(outcome.errors).toBeUndefined();
      expect(reviewerToolOf(outcome.model)).toBe(tool);
    }
  });

  it('defaults an omitted reviewer tool to opencode', () => {
    const result = parseInstallation(v1FileWithReviewer());
    expect(result.ok).toBe(true);
    if (result.ok) {
      const reviewer = (result.installation as { reviewer?: { tool?: string } }).reviewer;
      expect(reviewer?.tool).toBeUndefined();
      const outcome = deriveInstallationModel(result.installation);
      expect(reviewerToolOf(outcome.model)).toBe('opencode');
    }
  });

  it('refuses an unknown reviewer tool without naming the value', () => {
    const result = parseInstallation(v1FileWithReviewer('unknown-tool'));
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.errors).toEqual(['reviewer.tool: must be a known review tool']);
      expect(JSON.stringify(result.errors)).not.toContain('unknown-tool');
    }
    const installation = v1FileWithReviewer('unknown-tool') as unknown as FleetInstallation;
    const outcome = deriveInstallationModel(installation);
    expect(outcome.errors).toEqual(['reviewer.tool: must be a known review tool']);
    expect(reviewerToolOf(outcome.model)).toBeUndefined();
  });
});
