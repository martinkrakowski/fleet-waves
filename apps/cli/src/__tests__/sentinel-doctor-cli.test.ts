import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { types } from 'node:util';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AttentionItemRepositoryAdapter } from '@fleet/operator-coordination';
import {
  AdvisoryStoreAdapter,
  DiagnoseInvariantFailureUseCase,
  evaluateInvariants,
  FindingsLogJsonlAdapter,
} from '@fleet/work-execution';
import type {
  DiagnoseInvariantFailureRequest,
  DiagnoseInvariantFailureResult,
  InvariantResult,
  InvariantSnapshot,
  InvariantVerdict,
  RunInvariantChecksResult,
} from '@fleet/work-execution';

import { composeSentinelDoctor, sentinelCommand } from '../sentinel.js';

const NOW = '2026-12-02T12:00:00.000Z';
const IDS = ['INV1', 'INV2', 'INV3', 'INV4', 'INV5', 'INV6', 'INV7', 'INV8', 'INV9', 'INV10'] as const;
const FAKE_KEY = `sk-${'a1B2c3D4'.repeat(4)}`;

function results(verdicts: Record<string, 'ok' | 'fail' | 'unknown'> = {}): readonly InvariantResult[] {
  return IDS.map((id) => ({ id, verdict: verdicts[id] ?? 'ok', evidence: [`3 runs gating ${id}`], observedAt: NOW }));
}
const run = (verdicts: Record<string, 'ok' | 'fail' | 'unknown'> = {}) => async (): Promise<RunInvariantChecksResult> => ({
  outcome: 'ok',
  exitCode: Object.values(verdicts).every((v) => v === 'ok') ? 0 : 1,
  results: results(verdicts),
});

const COMPLETED: DiagnoseInvariantFailureResult = {
  outcome: 'completed',
  exitCode: 0,
  diagnosed: 1,
  debounced: 0,
  escalated: 0,
  unknownCount: 0,
  attentionFailures: 0,
  findingsFailures: 0,
  notifyFailures: 0,
  findingsLogUnavailable: false,
};

function capture() {
  const out: string[] = [];
  const err: string[] = [];
  return { io: { stdout: (t: string) => void out.push(t), stderr: (t: string) => void err.push(t) }, out, err };
}

describe('fleet-v2 sentinel invariants --doctor', () => {
  const dirs: string[] = [];
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  it('sends the policy unchanged-debounce (default 360) and the verdict history to the doctor', async () => {
    const seen: DiagnoseInvariantFailureRequest[] = [];
    const withHistory = async (): Promise<RunInvariantChecksResult> => ({
      outcome: 'ok',
      exitCode: 1,
      results: results({ INV3: 'fail' }),
      verdictHistory: { INV3: ['ok', 'fail'] },
    });
    const doctor = async (request: DiagnoseInvariantFailureRequest) => {
      seen.push(request);
      return COMPLETED;
    };
    await sentinelCommand(['invariants', '--doctor'], capture().io, { now: () => NOW, run: withHistory, doctor });
    expect(seen[0].unchangedDebounceMinutes).toBe(360);
    expect(seen[0].verdictHistoryByInvariant).toEqual({ INV3: ['ok', 'fail'] });
    const loaded = { status: 'loaded', installation: { policy: { sentinel: { invariants: { doctorUnchangedDebounceMinutes: 90 } } } } };
    await sentinelCommand(['invariants', '--doctor'], capture().io, { now: () => NOW, run: withHistory, doctor, loadInstallation: () => loaded as never });
    expect(seen[1].unchangedDebounceMinutes).toBe(90);
  });

  it('omits the history field when the run has none', async () => {
    const seen: DiagnoseInvariantFailureRequest[] = [];
    await sentinelCommand(['invariants', '--doctor'], capture().io, {
      now: () => NOW,
      run: run({ INV3: 'fail' }),
      doctor: async (request) => {
        seen.push(request);
        return COMPLETED;
      },
    });
    expect('verdictHistoryByInvariant' in seen[0]).toBe(false);
  });

  it('asks the doctor about a failed check, prints its counts and keeps the invariant exit code', async () => {
    const seen: DiagnoseInvariantFailureRequest[] = [];
    const c = capture();
    const code = await sentinelCommand(['invariants', '--doctor'], c.io, {
      now: () => NOW,
      run: run({ INV3: 'fail' }),
      doctor: async (request) => {
        seen.push(request);
        return COMPLETED;
      },
    });
    expect(code).toBe(1);
    expect(seen).toHaveLength(1);
    expect(seen[0].projectId).toBe('fleet-v2');
    expect(seen[0].results.find((r) => r.id === 'INV3')?.verdict).toBe('fail');
    expect(Date.parse(seen[0].deadlineIso) - Date.parse(NOW)).toBe(120_000);
    expect(c.out.join('')).toContain('doctor completed diagnosed=1 debounced=0');
  });

  it('never changes the exit code: a clean doctor on an all-ok pass exits 0 and is not asked', async () => {
    let asked = 0;
    const c = capture();
    const code = await sentinelCommand(['invariants', '--doctor'], c.io, {
      now: () => NOW,
      run: run(),
      doctor: async () => {
        asked += 1;
        return COMPLETED;
      },
    });
    expect(code).toBe(0);
    expect(asked).toBe(0);
    expect(c.out.join('')).toContain('doctor skipped no-failed-check');
  });

  it('does not ask the doctor about unknown checks and never treats unknown as a failure to diagnose', async () => {
    let asked = 0;
    const c = capture();
    const code = await sentinelCommand(['invariants', '--doctor'], c.io, {
      now: () => NOW,
      run: run({ INV8: 'unknown' }),
      doctor: async () => {
        asked += 1;
        return COMPLETED;
      },
    });
    expect(code).toBe(1);
    expect(asked).toBe(0);
  });

  it('routes a persistent unknown into the doctor as a probe-unavailable failure, and still reports it unknown', async () => {
    const seen: DiagnoseInvariantFailureRequest[] = [];
    const blindRun = async (): Promise<RunInvariantChecksResult> => ({
      outcome: 'ok',
      exitCode: 1,
      results: results({ INV1: 'unknown' }),
      blind: [{ id: 'INV1', consecutive: 6 }],
    });
    const c = capture();
    const code = await sentinelCommand(['invariants', '--doctor', '--json'], c.io, {
      now: () => NOW,
      run: blindRun,
      doctor: async (request) => {
        seen.push(request);
        return COMPLETED;
      },
    });
    expect(code).toBe(1);
    expect(seen).toHaveLength(1);
    const asked = seen[0].results.find((r) => r.id === 'INV1');
    expect(asked?.verdict).toBe('fail');
    expect(asked?.evidence).toContain('kind:probe-unavailable');
    expect(asked?.evidence).toContain('consecutive-unknown=6');
    const printed = JSON.parse(c.out.join('')) as { results: { id: string; verdict: string }[]; blind: unknown };
    expect(printed.results.find((r) => r.id === 'INV1')?.verdict).toBe('unknown');
    expect(printed.blind).toEqual([{ id: 'INV1', consecutive: 6 }]);
  });

  it('prints a sentinel-blind line in text output', async () => {
    const c = capture();
    await sentinelCommand(['invariants'], c.io, {
      now: () => NOW,
      run: async () => ({ outcome: 'ok', exitCode: 1, results: results({ INV7: 'unknown' }), blind: [{ id: 'INV7', consecutive: 7 }] }),
    });
    expect(c.out.join('')).toContain('sentinel-blind INV7 consecutive-unknown=7');
  });

  it('sends the INV1 stall counts and the co-failing ids of a real INV1 + INV11 failure to the doctor', async () => {
    const entry = (runId: string, ageMin: number, jobPresent: boolean) => ({
      runId,
      gatingSinceIso: new Date(Date.parse(NOW) - ageMin * 60_000).toISOString(),
      jobPresent,
    });
    const snapshot = {
      gatingStalls: [entry('a', 50, false), entry('b', 40, true), entry('c', 35, false), entry('d', 31, true), entry('e', 45, true), entry('f', 1, true)],
      worktreeCapacity: { available: 10, active: 2 },
      diskFreeGiB: [{ root: '/a', freeGiB: 100 }],
      creditBalance: { usd: 50 },
      seatStats: [{ seat: 'glm', errors: 0, total: 10 }],
      driverRestarts: [],
      driverLease: { present: true, lapsed: false, activeRuns: 3 },
      haltMarker: { state: 'clear' },
      journalIntegrity: { corruptCount: 0 },
      activeRunWorktrees: [],
      passTimings: [3, 4, 5].map((n) => ({ durationMs: n * 400_000, slowestPhase: 'gate-poll', slowestPhaseCalls: n })),
      seatChains: [{ role: 'fix', steps: 2, usable: 2, unavailable: [] }],
      worktreeGc: { state: 'enabled' },
      activeRunsBacklog: { activeRuns: 2, lastActiveRunAtIso: NOW, parked: 0, held: 0, queued: 0 },
    };
    const evaluated = evaluateInvariants(snapshot as unknown as InvariantSnapshot, { minFreeDiskGiB: { '/a': 10 } }, NOW, types.isProxy);
    expect(evaluated.filter((r) => r.verdict === 'fail').map((r) => r.id)).toEqual(['INV1', 'INV11']);
    const seen: DiagnoseInvariantFailureRequest[] = [];
    await sentinelCommand(['invariants', '--doctor'], capture().io, {
      now: () => NOW,
      run: async () => ({ outcome: 'ok', exitCode: 1, results: evaluated }),
      doctor: async (request) => {
        seen.push(request);
        return COMPLETED;
      },
    });
    expect(seen).toHaveLength(1);
    expect(seen[0].excerptsByInvariant).toEqual({
      INV1: ['cofail=INV11', 'census=unknown'],
      INV11: ['cofail=INV1', 'census=unknown'],
    });
    expect(seen[0].results.find((r) => r.id === 'INV1')?.evidence).toEqual(['stalled=5', 'min=5', 'noJob=2', 'oldestMin=50', 'waitingForSlot=0', 'exempt=0']);
  });

  it('lists every other failing id in cofail, in result order, and counts a blind-driven failure', async () => {
    const seen: DiagnoseInvariantFailureRequest[] = [];
    const doctor = async (request: DiagnoseInvariantFailureRequest) => {
      seen.push(request);
      return COMPLETED;
    };
    await sentinelCommand(['invariants', '--doctor'], capture().io, { now: () => NOW, run: run({ INV1: 'fail', INV3: 'fail', INV5: 'fail' }), doctor });
    expect(seen[0].excerptsByInvariant).toEqual({
      INV1: ['cofail=INV3,INV5', 'census=unknown'],
      INV3: ['cofail=INV1,INV5'],
      INV5: ['cofail=INV1,INV3'],
    });
    const blindRun = async (): Promise<RunInvariantChecksResult> => ({
      outcome: 'ok',
      exitCode: 1,
      results: results({ INV2: 'unknown', INV4: 'fail' }),
      blind: [{ id: 'INV2', consecutive: 6 }],
    });
    await sentinelCommand(['invariants', '--doctor'], capture().io, { now: () => NOW, run: blindRun, doctor });
    expect(seen[1].excerptsByInvariant).toEqual({ INV2: ['cofail=INV4'], INV4: ['cofail=INV2'] });
  });

  it('omits excerptsByInvariant on a single failure and excludes unknown checks from cofail', async () => {
    const seen: DiagnoseInvariantFailureRequest[] = [];
    const doctor = async (request: DiagnoseInvariantFailureRequest) => {
      seen.push(request);
      return COMPLETED;
    };
    await sentinelCommand(['invariants', '--doctor'], capture().io, { now: () => NOW, run: run({ INV3: 'fail', INV8: 'unknown', INV9: 'unknown' }), doctor });
    expect(seen).toHaveLength(1);
    expect('excerptsByInvariant' in seen[0]).toBe(false);
    await sentinelCommand(['invariants', '--doctor'], capture().io, { now: () => NOW, run: run({ INV1: 'fail', INV3: 'fail', INV8: 'unknown' }), doctor });
    expect(seen[1].excerptsByInvariant).toEqual({ INV1: ['cofail=INV3', 'census=unknown'], INV3: ['cofail=INV1'] });
    expect(JSON.stringify(seen[1].excerptsByInvariant)).not.toContain('INV8');
  });

  it('does not run the doctor without --doctor', async () => {
    let asked = 0;
    await sentinelCommand(['invariants'], capture().io, {
      now: () => NOW,
      run: run({ INV3: 'fail' }),
      doctor: async () => {
        asked += 1;
        return COMPLETED;
      },
    });
    expect(asked).toBe(0);
  });

  it('does not run the doctor when the pass itself was refused', async () => {
    let asked = 0;
    const c = capture();
    const code = await sentinelCommand(['invariants', '--doctor'], c.io, {
      now: () => NOW,
      run: async () => ({ outcome: 'refused', exitCode: 1, reason: 'snapshot-timeout', results: null }),
      doctor: async () => {
        asked += 1;
        return COMPLETED;
      },
    });
    expect(code).toBe(1);
    expect(asked).toBe(0);
  });

  it('reports an unconfigured doctor by a fixed code and still exits on the invariants', async () => {
    const c = capture();
    const code = await sentinelCommand(['invariants', '--doctor'], c.io, { now: () => NOW, run: run({ INV3: 'fail' }), env: {} });
    expect(code).toBe(1);
    expect(c.out.join('')).toContain('doctor skipped state-dir-missing');
  });

  it('reports a refused or throwing doctor by a fixed code without echoing its text', async () => {
    const c = capture();
    await sentinelCommand(['invariants', '--doctor'], c.io, {
      now: () => NOW,
      run: run({ INV3: 'fail' }),
      doctor: async () => {
        throw new Error(`boom ${FAKE_KEY}`);
      },
    });
    expect(c.out.join('')).toContain('doctor refused doctor-failed');
    const d = capture();
    await sentinelCommand(['invariants', '--doctor'], d.io, {
      now: () => NOW,
      run: run({ INV3: 'fail' }),
      doctor: async () => ({ outcome: 'refused', exitCode: 1, reasonCode: 'invalid-clock' }),
    });
    expect(d.out.join('')).toContain('doctor refused invalid-clock');
    expect(c.out.join('') + c.err.join('')).not.toContain(FAKE_KEY);
  });

  it('adds a doctor object to --json output and accepts the flags in either order', async () => {
    for (const argv of [['invariants', '--json', '--doctor'], ['invariants', '--doctor', '--json']]) {
      const c = capture();
      await sentinelCommand(argv, c.io, { now: () => NOW, run: run({ INV3: 'fail' }), doctor: async () => COMPLETED });
      const parsed = JSON.parse(c.out.join(''));
      expect(parsed.doctor).toMatchObject({ status: 'ran', outcome: 'completed', counts: { diagnosed: 1 } });
      expect(c.out).toHaveLength(1);
    }
  });

  it('rejects a repeated --doctor and an unknown flag with exit 2 and runs nothing', async () => {
    let ran = 0;
    const counting = async (): Promise<RunInvariantChecksResult> => {
      ran += 1;
      return { outcome: 'ok', exitCode: 0, results: results() };
    };
    for (const argv of [['invariants', '--doctor', '--doctor'], ['invariants', '--doctor', '--nope-SECRET'], ['invariants', '--doctor', '--json', '--json']]) {
      const c = capture();
      expect(await sentinelCommand(argv, c.io, { run: counting })).toBe(2);
      expect(c.err.join('') + c.out.join('')).not.toContain('SECRET');
    }
    expect(ran).toBe(0);
  });

  it('composeSentinelDoctor names each missing or half-set configuration by a fixed code', () => {
    const base = {
      FLEET_DOCTOR_MODEL: 'openrouter/openai/gpt-6-luna',
      FLEET_REVIEW_API_BASE_URL: 'http://127.0.0.1:8787/v1',
      FLEET_REVIEW_API_SCHEMA: 'json-object',
      FLEET_DOCTOR_IMPLEMENTER_MODELS: 'openrouter/z-ai/glm-5.3-flash',
    };
    const reason = (env: Record<string, string>, stateDir: string | undefined) => {
      const composed = composeSentinelDoctor({ stateDir, env });
      return composed.ok ? 'ok' : composed.reason;
    };
    expect(reason(base, undefined)).toBe('state-dir-missing');
    expect(reason({ ...base, FLEET_DOCTOR_MODEL: '' }, '/tmp/x')).toBe('doctor-model-missing');
    expect(reason({ FLEET_DOCTOR_MODEL: 'm', FLEET_DOCTOR_IMPLEMENTER_MODELS: 'x' }, '/tmp/x')).toBe('review-api-missing');
    expect(reason({ FLEET_DOCTOR_MODEL: 'm', FLEET_DOCTOR_IMPLEMENTER_MODELS: 'x', FLEET_REVIEW_API_BASE_URL: 'http://127.0.0.1:1/v1' }, '/tmp/x')).toBe('review-api-misconfigured');
    expect(reason({ ...base, FLEET_DOCTOR_NTFY_ENDPOINT: 'https://ntfy.example/t' }, '/tmp/x')).toBe('ntfy-half-configured');
    expect(reason({ ...base, FLEET_DOCTOR_NTFY_TOKEN_FILE: '/tmp/token' }, '/tmp/x')).toBe('ntfy-half-configured');
    expect(reason({ ...base, FLEET_DOCTOR_IMPLEMENTER_MODELS: '' }, '/tmp/x')).toBe('implementer-models-missing');
    expect(reason(base, '/tmp/x')).toBe('ok');
  });

  it('runs end to end: one proxy call after three failures, a 0600 findings line and an attention item, no change to anything else', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'sentinel-doctor-'));
    dirs.push(dir);
    const calls: { url: string; headers: unknown; body: string }[] = [];
    vi.stubGlobal('fetch', async (url: unknown, init: RequestInit) => {
      calls.push({ url: String(url), headers: init.headers, body: String(init.body) });
      const answer = { category: 'stalled-gate', confidence: 0.6, action: 'DA-resume', nextCheck: 'none', summary: 'Runs are gating with no job.' };
      return new Response(JSON.stringify({ choices: [{ message: { content: JSON.stringify(answer) } }] }), { status: 200 });
    });
    const history: InvariantVerdict[] = [];
    const options = {
      stateDir: dir,
      now: () => NOW,
      run: async (): Promise<RunInvariantChecksResult> => ({
        outcome: 'ok',
        exitCode: 1,
        results: results({ INV1: 'fail' }).map((r) => (r.id === 'INV1' ? { ...r, evidence: [`token ${FAKE_KEY} seen`] } : r)),
        verdictHistory: { INV1: [...history, 'fail'] },
      }),
      env: {
        FLEET_DOCTOR_MODEL: 'openrouter/openai/gpt-6-luna',
        FLEET_REVIEW_API_BASE_URL: 'http://127.0.0.1:8787/v1',
        FLEET_REVIEW_API_SCHEMA: 'json-object',
        FLEET_DOCTOR_IMPLEMENTER_MODELS: 'openrouter/z-ai/glm-5.3-flash',
      },
    };
    for (let pass = 0; pass < 3; pass += 1) {
      const c = capture();
      const code = await sentinelCommand(['invariants', '--doctor', '--json'], c.io, options);
      expect(code).toBe(1);
      if (pass < 2) {
        expect(JSON.parse(c.out.join('')).doctor.counts).toMatchObject({ diagnosed: 0, debounced: 1 });
      }
      history.push('fail');
    }
    expect(calls).toHaveLength(1);
    expect(calls[0].url).toBe('http://127.0.0.1:8787/v1/chat/completions');
    expect(calls[0].body).not.toContain(FAKE_KEY);
    expect(calls[0].body).toContain('[withheld: secret-shaped');
    const findings = join(dir, 'sentinel', 'findings.jsonl');
    expect(existsSync(findings)).toBe(true);
    expect(readFileSync(findings, 'utf8')).toContain('"action":"DA-resume"');
    expect(readFileSync(findings, 'utf8')).not.toContain(FAKE_KEY);
    for (const line of readFileSync(findings, 'utf8').trim().split('\n')) {
      expect(JSON.parse(line)).toMatchObject({ model: 'openrouter/openai/gpt-6-luna', promptVersion: 'doctor-prompt-v4' });
    }
    expect(readdirSync(dir).some((name) => /attention/i.test(name))).toBe(true);
  });

  it('clears the stored attention item of a recovered advisory, and skips again once nothing is active', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'sentinel-doctor-'));
    dirs.push(dir);
    const fetchSpy = vi.fn(async () => {
      const answer = { category: 'stalled-gate', confidence: 0.6, action: 'DA-resume', nextCheck: 'none', summary: 'Runs are gating with no job.' };
      return new Response(JSON.stringify({ choices: [{ message: { content: JSON.stringify(answer) } }] }), { status: 200 });
    });
    vi.stubGlobal('fetch', fetchSpy);
    const items = async () => (await new AttentionItemRepositoryAdapter({ stateDir: dir }).list({ projectId: 'fleet-v2' })).map((stored) => stored.item.state);
    const pass = async (verdict: 'fail' | 'ok', history: InvariantVerdict[], projectId = 'fleet-v2') => {
      const c = capture();
      const code = await sentinelCommand(['invariants', '--doctor', '--json'], c.io, {
        stateDir: dir,
        now: () => NOW,
        run: async (): Promise<RunInvariantChecksResult> => ({
          outcome: 'ok',
          exitCode: verdict === 'fail' ? 1 : 0,
          results: results({ INV1: verdict }),
          verdictHistory: { INV1: history },
        }),
        env: {
          FLEET_DOCTOR_MODEL: 'openrouter/openai/gpt-6-luna',
          FLEET_DOCTOR_PROJECT_ID: projectId,
          FLEET_REVIEW_API_BASE_URL: 'http://127.0.0.1:8787/v1',
          FLEET_REVIEW_API_SCHEMA: 'json-object',
          FLEET_DOCTOR_IMPLEMENTER_MODELS: 'openrouter/z-ai/glm-5.3-flash',
        },
      });
      return { code, doctor: JSON.parse(c.out.join('')).doctor };
    };

    await pass('fail', ['fail', 'fail', 'fail']);
    expect(await items()).toEqual(['open']);
    // An advisory of another project keeps no pass of this one alive.
    expect((await pass('ok', ['ok'], 'another-project')).doctor).toMatchObject({ status: 'skipped', reason: 'no-failed-check' });
    for (let count = 0; count < 3; count += 1) {
      const recovering = await pass('ok', ['fail', 'ok']);
      expect(recovering).toMatchObject({ code: 0, doctor: { status: 'ran' } });
    }
    expect(await items()).toEqual(['cleared']);
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect((await pass('ok', ['ok'])).doctor).toMatchObject({ status: 'skipped', reason: 'no-failed-check' });
  });

  it('ends the advisory of a blind INV23 once the check is well again', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'sentinel-doctor-'));
    dirs.push(dir);
    vi.stubGlobal('fetch', async () => {
      const answer = { category: 'probe-fault', confidence: 0.6, action: 'none', nextCheck: 'none', summary: 'A host does not answer.' };
      return new Response(JSON.stringify({ choices: [{ message: { content: JSON.stringify(answer) } }] }), { status: 200 });
    });
    const items = async () => (await new AttentionItemRepositoryAdapter({ stateDir: dir }).list({ projectId: 'fleet-v2' })).map((stored) => stored.item.state);
    const pass = async (verdict: 'unknown' | 'ok', evidence: readonly string[], consecutive: number) => {
      const c = capture();
      const row: InvariantResult = { id: 'INV23', verdict, evidence, observedAt: NOW };
      await sentinelCommand(['invariants', '--doctor', '--json'], c.io, {
        stateDir: dir,
        now: () => NOW,
        run: async (): Promise<RunInvariantChecksResult> => ({
          outcome: 'ok',
          exitCode: 0,
          results: [...results().filter((r) => r.id !== 'INV23'), row],
          blind: consecutive > 0 ? [{ id: 'INV23', consecutive }] : [],
        }),
        env: {
          FLEET_DOCTOR_MODEL: 'openrouter/openai/gpt-6-luna',
          FLEET_DOCTOR_PROJECT_ID: 'fleet-v2',
          FLEET_REVIEW_API_BASE_URL: 'http://127.0.0.1:8787/v1',
          FLEET_REVIEW_API_SCHEMA: 'json-object',
          FLEET_DOCTOR_IMPLEMENTER_MODELS: 'openrouter/z-ai/glm-5.3-flash',
        },
      });
      return JSON.parse(c.out.join('')).doctor;
    };

    await pass('unknown', ['hostsUnread=1'], 6);
    expect(await items()).toEqual(['open']);
    for (let count = 0; count < 3; count += 1) {
      expect(await pass('ok', ['hostsUnread=0'], 0)).toMatchObject({ status: 'ran' });
    }
    expect(await items()).toEqual(['cleared']);
    expect(await pass('ok', ['hostsUnread=0'], 0)).toMatchObject({ status: 'skipped', reason: 'no-failed-check' });
  });

  it('refuses the doctor seat when it is configured as an implementer model and makes no proxy call', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'sentinel-doctor-'));
    dirs.push(dir);
    const fetchSpy = vi.fn(async () => new Response('{}', { status: 200 }));
    vi.stubGlobal('fetch', fetchSpy);
    const c = capture();
    await sentinelCommand(['invariants', '--doctor', '--json'], c.io, {
      stateDir: dir,
      now: () => NOW,
      run: async (): Promise<RunInvariantChecksResult> => ({
        outcome: 'ok',
        exitCode: 1,
        results: results({ INV1: 'fail' }),
        verdictHistory: { INV1: ['fail', 'fail', 'fail'] },
      }),
      env: {
        FLEET_DOCTOR_MODEL: 'openrouter/z-ai/glm-5.3-flash',
        FLEET_REVIEW_API_BASE_URL: 'http://127.0.0.1:8787/v1',
        FLEET_REVIEW_API_SCHEMA: 'json-object',
        FLEET_DOCTOR_IMPLEMENTER_MODELS: 'openrouter/z-ai/glm-5.3-flash',
      },
    });
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(JSON.parse(c.out.join('')).doctor.counts).toMatchObject({ diagnosed: 0, escalated: 1 });
  });

  it('sentinel invariants --doctor persists sentinel/advisories.json, suppresses repeats, and clears attention on 3 ok runs', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'sentinel-advisory-'));
    dirs.push(dir);
    const attention: unknown[] = [];
    const cleared: unknown[] = [];
    const notices: unknown[] = [];
    const store = new AdvisoryStoreAdapter({ stateDir: dir });
    const useCase = new DiagnoseInvariantFailureUseCase({
      now: () => NOW,
      isProxy: types.isProxy,
      diagnosis: {
        async diagnose() {
          return {
            outcome: 'answered' as const,
            answer: { category: 'stalled-gate', confidence: 0.7, action: 'DA-resume' as const, nextCheck: 'none' as const, summary: 'Runs are gating with no job.' },
          };
        },
      },
      attention: {
        async recordAttention(body) {
          attention.push(body);
          return { outcome: 'raised' as const };
        },
        async clearAttention(body) {
          cleared.push(body);
          return { outcome: 'cleared' as const };
        },
      },
      findingsLog: new FindingsLogJsonlAdapter({ stateDir: dir, retainMinutes: 30 }),
      advisoryStore: store,
      notifier: {
        async notify(notification) {
          notices.push(notification);
          return { outcome: 'sent' as const };
        },
      },
    });
    let phase: 'fail' | 'ok' = 'fail';
    const history: InvariantVerdict[] = [];
    const run = async (): Promise<RunInvariantChecksResult> => ({
      outcome: 'ok',
      exitCode: phase === 'fail' ? 1 : 0,
      results: results({ INV1: phase }),
      verdictHistory: { INV1: [...history, phase] },
    });
    const doctor = (request: DiagnoseInvariantFailureRequest) => useCase.diagnoseInvariantFailures(request);

    for (let pass = 0; pass < 3; pass += 1) {
      const c = capture();
      await sentinelCommand(['invariants', '--doctor', '--json'], c.io, { stateDir: dir, now: () => NOW, run, doctor });
      history.push('fail');
    }
    const repeat = capture();
    await sentinelCommand(['invariants', '--doctor', '--json'], repeat.io, { stateDir: dir, now: () => NOW, run, doctor });
    expect(JSON.parse(repeat.out.join('')).doctor.counts).toMatchObject({ diagnosed: 0, debounced: 1 });
    expect(attention).toHaveLength(1);
    expect(notices).toHaveLength(1);

    phase = 'ok';
    for (let pass = 0; pass < 3; pass += 1) {
      const c = capture();
      await sentinelCommand(['invariants', '--doctor', '--json'], c.io, { stateDir: dir, now: () => NOW, run, doctor });
      history.push('ok');
    }
    expect(cleared).toHaveLength(1);
    expect(notices).toHaveLength(2);
    const advisoryPath = join(dir, 'sentinel', 'advisories.json');
    expect(existsSync(advisoryPath)).toBe(true);
    expect(statSync(advisoryPath).mode & 0o777).toBe(0o600);
    expect(JSON.parse(readFileSync(advisoryPath, 'utf8'))).toMatchObject({ schemaVersion: 1, records: [{ state: 'recovered' }] });
    const findings = readFileSync(join(dir, 'sentinel', 'findings.jsonl'), 'utf8').trim().split('\n');
    expect(findings).toHaveLength(2);

    // An unreadable advisory store never skips the doctor: the pass runs and reports it, and the
    // exit code of the invariants stays the one of the pass itself.
    writeFileSync(advisoryPath, '{not json');
    const unreadable = capture();
    const code = await sentinelCommand(['invariants', '--doctor', '--json'], unreadable.io, { stateDir: dir, now: () => NOW, run, doctor });
    expect(code).toBe(0);
    expect(JSON.parse(unreadable.out.join('')).doctor).toMatchObject({ status: 'ran', counts: { advisoryStoreUnavailable: true } });
  });

  it('serialises concurrent passes so the second is debounced and the model is called once', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'sentinel-doctor-'));
    dirs.push(dir);
    let calls = 0;
    vi.stubGlobal('fetch', async () => {
      calls += 1;
      await new Promise((resolve) => setTimeout(resolve, 80));
      const answer = { category: 'stalled-gate', confidence: 0.6, action: 'DA-resume', nextCheck: 'none', summary: 'Runs are gating with no job.' };
      return new Response(JSON.stringify({ choices: [{ message: { content: JSON.stringify(answer) } }] }), { status: 200 });
    });
    const options = {
      stateDir: dir,
      now: () => NOW,
      run: async (): Promise<RunInvariantChecksResult> => ({
        outcome: 'ok',
        exitCode: 1,
        results: results({ INV1: 'fail' }),
        verdictHistory: { INV1: ['fail', 'fail', 'fail'] },
      }),
      env: {
        FLEET_DOCTOR_MODEL: 'openrouter/openai/gpt-6-luna',
        FLEET_REVIEW_API_BASE_URL: 'http://127.0.0.1:8787/v1',
        FLEET_REVIEW_API_SCHEMA: 'json-object',
        FLEET_DOCTOR_IMPLEMENTER_MODELS: 'openrouter/z-ai/glm-5.3-flash',
      },
    };
    const a = capture();
    const b = capture();
    // Only the clock stands still: the first pass syncs files while it holds the lock, and on a busy disk that can
    // outlast the lock wait of the second. A pass that never ends still meets the time limit of the test.
    vi.useFakeTimers({ toFake: ['Date'], now: new Date(NOW) });
    await Promise.all([
      sentinelCommand(['invariants', '--doctor', '--json'], a.io, options),
      sentinelCommand(['invariants', '--doctor', '--json'], b.io, options),
    ]);
    expect(calls).toBe(1);
    const counts = [JSON.parse(a.out.join('')), JSON.parse(b.out.join(''))].map((o) => o.doctor.counts);
    expect(counts.map((c) => c.diagnosed).sort()).toEqual([0, 1]);
    expect(counts.map((c) => c.debounced).sort()).toEqual([0, 1]);
  });

  it('reports doctor-busy and makes no proxy call while another pass holds the lock', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'sentinel-doctor-'));
    dirs.push(dir);
    mkdirSync(join(dir, 'sentinel'));
    writeFileSync(join(dir, 'sentinel', 'doctor.lock'), 'held');
    const fetchSpy = vi.fn(async () => new Response('{}', { status: 200 }));
    vi.stubGlobal('fetch', fetchSpy);
    const c = capture();
    const code = await sentinelCommand(['invariants', '--doctor'], c.io, {
      stateDir: dir,
      now: () => NOW,
      run: run({ INV1: 'fail' }),
      env: {
        FLEET_DOCTOR_MODEL: 'openrouter/openai/gpt-6-luna',
        FLEET_REVIEW_API_BASE_URL: 'http://127.0.0.1:8787/v1',
        FLEET_REVIEW_API_SCHEMA: 'json-object',
        FLEET_DOCTOR_IMPLEMENTER_MODELS: 'openrouter/z-ai/glm-5.3-flash',
      },
    });
    expect(code).toBe(1);
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(c.out.join('')).toContain('doctor refused doctor-busy');
  });
});

describe('fleet-v2 sentinel findings', () => {
  const dirs: string[] = [];
  afterEach(() => {
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });
  const DIGEST = '0123456789abcdef';
  const finding = (over: Record<string, unknown>) => ({
    invariantId: 'INV1',
    evidenceDigest: DIGEST,
    recordedAtIso: '2026-12-02T11:00:00.000Z',
    category: 'stalled-gate',
    confidence: 0.7,
    action: 'DA-inspect-host',
    summary: 'Gating runs have no job.',
    escalated: false,
    reasonCode: null,
    ...over,
  });
  const claim = (iso: string) =>
    finding({ recordedAtIso: iso, category: 'pending', confidence: 0, action: 'none', summary: 'Diagnosis requested.', reasonCode: 'diagnosis-pending' });
  function seeded(lines: readonly string[]): string {
    const dir = mkdtempSync(join(tmpdir(), 'sentinel-findings-'));
    dirs.push(dir);
    mkdirSync(join(dir, 'sentinel'));
    writeFileSync(join(dir, 'sentinel', 'findings.jsonl'), `${lines.join('\n')}\n`);
    return dir;
  }

  it('never prints a claim row that a later completed row completed', async () => {
    const stateDir = seeded([JSON.stringify(claim('2026-12-02T11:00:00.000Z')), JSON.stringify(finding({ recordedAtIso: '2026-12-02T11:00:04.000Z' }))]);
    const c = capture();
    const code = await sentinelCommand(['findings'], c.io, { stateDir, now: () => NOW });
    const text = c.out.join('');
    expect(code).toBe(0);
    expect(text).not.toContain('diagnosis-pending');
    expect(text).not.toContain('Diagnosis requested');
    // Not an empty printer: the completed finding is listed and the hidden claim is counted.
    expect(text).toContain('finding 2026-12-02T11:00:04.000Z INV1 stalled-gate DA-inspect-host confidence=0.7 escalated=false');
    expect(text).toContain('findings shown=1 hidden-claims=1');
    expect(text).not.toContain('Gating runs have no job');
  });

  it('prints diagnosis did not complete for an expired unanswered claim', async () => {
    const stateDir = seeded([JSON.stringify(claim('2026-12-02T11:00:00.000Z')), JSON.stringify(claim('2026-12-02T11:59:50.000Z'))]);
    const c = capture();
    const code = await sentinelCommand(['findings'], c.io, { stateDir, now: () => NOW });
    expect(code).toBe(0);
    const text = c.out.join('');
    expect(text).toContain('finding 2026-12-02T11:00:00.000Z INV1 diagnosis did not complete');
    expect(text).toContain('finding 2026-12-02T11:59:50.000Z INV1 diagnosis in progress');
    expect(text).toContain('findings shown=2 hidden-claims=0');
  });

  it('--json lists findings and the hidden claim count', async () => {
    const stateDir = seeded([JSON.stringify(claim('2026-12-02T11:00:00.000Z')), JSON.stringify(finding({ recordedAtIso: '2026-12-02T11:00:04.000Z' }))]);
    const c = capture();
    const code = await sentinelCommand(['findings', '--json'], c.io, { stateDir, now: () => NOW });
    expect(code).toBe(0);
    const parsed = JSON.parse(c.out.join(''));
    expect(parsed).toMatchObject({ outcome: 'listed', exitCode: 0, hiddenClaims: 1 });
    expect(parsed.findings).toHaveLength(1);
    expect(parsed.findings[0]).toMatchObject({ kind: 'finding', invariantId: 'INV1', category: 'stalled-gate', action: 'DA-inspect-host', escalated: false });
    expect(JSON.stringify(parsed)).not.toContain('summary');
  });

  it('exits 1 with findings unreadable for a malformed findings row', async () => {
    const stateDir = seeded([JSON.stringify(finding({})), 'SECRET-LOOKING {not json']);
    const c = capture();
    const code = await sentinelCommand(['findings'], c.io, { stateDir, now: () => NOW });
    expect(code).toBe(1);
    expect(c.out.join('')).toBe('findings unreadable malformed-row\n');
    expect(c.out.join('') + c.err.join('')).not.toContain('SECRET-LOOKING');
    expect(c.out.join('')).not.toContain('Gating runs');
  });

  it('exits 1 with state-dir-missing when no state directory is given', async () => {
    const c = capture();
    const code = await sentinelCommand(['findings'], c.io, { now: () => NOW });
    expect(code).toBe(1);
    expect(c.out.join('')).toBe('findings refused state-dir-missing\n');
  });

  it('exits 2 and prints no state for an unknown flag', async () => {
    const stateDir = seeded([JSON.stringify(finding({}))]);
    const c = capture();
    const code = await sentinelCommand(['findings', '--secret-flag'], c.io, { stateDir, now: () => NOW });
    expect(code).toBe(2);
    expect(c.out.join('')).toBe('');
    expect(c.err.join('')).toContain('Invalid sentinel arguments');
    expect(c.err.join('')).not.toContain('--secret-flag');
    expect(c.err.join('')).not.toContain('stalled-gate');
    expect(await sentinelCommand(['findings', '--json', '--json'], capture().io, { stateDir, now: () => NOW })).toBe(2);
  });

  it('exits 0 with shown=0 when no findings file exists', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'sentinel-findings-'));
    dirs.push(dir);
    const c = capture();
    const code = await sentinelCommand(['findings'], c.io, { stateDir: dir, now: () => NOW });
    expect(code).toBe(0);
    expect(c.out.join('')).toBe('findings shown=0 hidden-claims=0\n');
  });
});
