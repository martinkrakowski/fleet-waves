/** `fleet-v2 state compact-assessments`: folds the assessments store's pending delta into its snapshot. */

import { mkdtempSync, promises as fs, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import * as path from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import { EvidenceAssessmentRepositoryAdapter } from '@fleet/evidence-and-acceptance';

import { runCli, type CliIo } from '../index.js';

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function io(): { io: CliIo; out: string[]; err: string[] } {
  const out: string[] = [];
  const err: string[] = [];
  return { io: { stdout: (t) => out.push(t), stderr: (t) => err.push(t) }, out, err };
}

function assessment(id: string, revision: number): never {
  return {
    id,
    projectId: 'proj-1',
    attemptId: `att-${id}`,
    candidateHeadSha: `head-${id}`,
    policyRevision: 'pol-1',
    implementerModel: 'provider-b/model-implementer',
    requiredChecks: [],
    state: 'pending',
    verificationReceipts: [],
    reviewReceipts: [],
    findingDispositions: [],
    acceptanceReceiptId: null,
    blockers: [],
    revision,
    updatedAtIso: '2026-12-13T10:00:00.000Z',
  } as never;
}

describe('state compact-assessments', () => {
  it('folds a pending delta, then reports nothing pending, and state check stays ok', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'fleet-compact-assessments-'));
    dirs.push(dir);
    await new EvidenceAssessmentRepositoryAdapter({ stateDir: dir, deltaAppend: false }).saveAssessment(assessment('a-0', 1));
    const adapter = new EvidenceAssessmentRepositoryAdapter({ stateDir: dir, deltaAppend: true });
    await adapter.saveAssessment(assessment('a-1', 1));
    await adapter.saveAssessment(assessment('a-2', 1));
    await adapter.saveAssessment(assessment('a-1', 2));
    const deltaPath = path.join(dir, 'assessments.json.delta');
    await expect(fs.stat(deltaPath)).resolves.toBeTruthy();

    const check = io();
    const checkCode = await runCli(['--state-dir', dir, 'state', 'check'], check.io);
    expect(check.out.join('')).toContain('assessments.json: ok');
    expect(checkCode).toBeLessThanOrEqual(1);

    const first = io();
    expect(await runCli(['--state-dir', dir, 'state', 'compact-assessments'], first.io)).toBe(0);
    expect(first.out.join('')).toContain('folded 3 pending records');
    await expect(fs.stat(deltaPath)).rejects.toMatchObject({ code: 'ENOENT' });
    const snapshot = JSON.parse(await fs.readFile(path.join(dir, 'assessments.json'), 'utf8')) as { id: string; revision: number }[];
    expect(snapshot.map((r) => [r.id, r.revision])).toEqual([['a-0', 1], ['a-1', 2], ['a-2', 1]]);

    const second = io();
    expect(await runCli(['--state-dir', dir, 'state', 'compact-assessments'], second.io)).toBe(0);
    expect(second.out.join('')).toContain('no pending delta');
  });

  it('a damaged delta fails state check and state compact-assessments', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'fleet-compact-assessments-'));
    dirs.push(dir);
    await new EvidenceAssessmentRepositoryAdapter({ stateDir: dir, deltaAppend: false }).saveAssessment(assessment('a-0', 1));
    const adapter = new EvidenceAssessmentRepositoryAdapter({ stateDir: dir, deltaAppend: true });
    await adapter.saveAssessment(assessment('a-1', 1));
    await adapter.saveAssessment(assessment('a-1', 2));
    const deltaPath = path.join(dir, 'assessments.json.delta');
    const text = await fs.readFile(deltaPath, 'utf8');
    await fs.writeFile(deltaPath, text.replace('\n', '\nnot json\n'));
    const check = io();
    expect(await runCli(['--state-dir', dir, 'state', 'check'], check.io)).toBe(1);
    expect(check.out.join('')).toContain('pending delta');
    const failed = io();
    expect(await runCli(['--state-dir', dir, 'state', 'compact-assessments'], failed.io)).toBe(1);
  });

  it('refuses extra arguments', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'fleet-compact-assessments-'));
    dirs.push(dir);
    const r = io();
    expect(await runCli(['--state-dir', dir, 'state', 'compact-assessments', 'x'], r.io)).toBe(2);
  });
});
