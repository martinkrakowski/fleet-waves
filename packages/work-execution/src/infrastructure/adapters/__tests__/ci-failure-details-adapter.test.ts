// CB41: the CI failure class and the bounded, screened quality issue list.
import { describe, expect, it } from 'vitest';

import { CiFailureDetailsAdapter } from '../CiFailureDetailsAdapter.adapter.js';
import { ciIssueFindingsOf } from '../../../domain/lane-run-handover.js';

const HEAD = 'a'.repeat(40);

type Call = readonly string[];

function adapterOver(answers: Record<string, { exitCode: number; stdout: string }>, calls: Call[] = []): CiFailureDetailsAdapter {
  return new CiFailureDetailsAdapter({
    owner: 'o',
    repo: 'r',
    runGh: async (args) => {
      calls.push(args);
      const hit = Object.entries(answers).find(([fragment]) => (args[1] ?? '').includes(fragment));
      return { exitCode: hit?.[1].exitCode ?? 1, stdout: hit?.[1].stdout ?? '', stderr: '' };
    },
  });
}

const runs = (items: readonly Record<string, unknown>[]) => ({ exitCode: 0, stdout: JSON.stringify({ check_runs: items }) });

describe('CiFailureDetailsAdapter', () => {
  it('lists the annotated issues of a failing quality check as quality-only', async () => {
    const calls: Call[] = [];
    const adapter = adapterOver({
      '/check-runs?': runs([
        { id: 1, name: 'ci', conclusion: 'success' },
        { id: 2, name: 'SonarCloud Code Analysis', conclusion: 'failure', output: { title: 'Quality Gate failed' } },
      ]),
      '/check-runs/2/annotations': {
        exitCode: 0,
        stdout: JSON.stringify([
          { path: 'src/a.ts', start_line: 9, title: 'typescript:S3776', message: 'Reduce\ncomplexity\u0007 of this function' },
          { path: '/etc/passwd', start_line: 1, title: 'x', message: 'absolute path is dropped' },
        ]),
      },
    }, calls);
    const details = await adapter.readHeadCiFailureDetails({ headSha: HEAD });
    expect(details).toEqual({
      headSha: HEAD,
      failureClass: 'quality-only',
      issues: [
        { rule: 'typescript:S3776', filePath: 'src/a.ts', line: 9, message: 'Reduce complexity of this function' },
        { rule: 'x', filePath: null, line: 1, message: 'absolute path is dropped' },
      ],
    });
    // Read-only GET calls only.
    expect(calls.every((call) => call[0] === 'api' && !call.includes('-X') && !call.includes('--method'))).toBe(true);
  });

  it('names the check headline when the quality check has no annotation', async () => {
    const adapter = adapterOver({
      '/check-runs?': runs([{ id: 2, name: 'SonarCloud', conclusion: 'failure', output: { title: 'D Reliability Rating on New Code (is worse than A)' } }]),
      '/annotations': { exitCode: 0, stdout: '[]' },
    });
    const details = await adapter.readHeadCiFailureDetails({ headSha: HEAD });
    expect(details.failureClass).toBe('quality-only');
    expect(details.issues).toEqual([
      { rule: 'SonarCloud', filePath: null, line: null, message: 'D Reliability Rating on New Code (is worse than A)' },
    ]);
  });

  it('a failing test check beside the quality check is other, with no issues read', async () => {
    const calls: Call[] = [];
    const adapter = adapterOver({
      '/check-runs?': runs([
        { id: 1, name: 'ci', conclusion: 'failure' },
        { id: 2, name: 'SonarCloud', conclusion: 'failure' },
      ]),
    }, calls);
    expect(await adapter.readHeadCiFailureDetails({ headSha: HEAD })).toEqual({ headSha: HEAD, failureClass: 'other', issues: [] });
    expect(calls).toHaveLength(1);
  });

  it('bounds the list at 20 issues', async () => {
    const many = Array.from({ length: 50 }, (_, index) => ({ path: `src/f${index}.ts`, start_line: index, title: 't', message: `m${index}` }));
    const adapter = adapterOver({
      '/check-runs?': runs([{ id: 2, name: 'SonarCloud', conclusion: 'failure' }]),
      '/annotations': { exitCode: 0, stdout: JSON.stringify(many) },
    });
    expect((await adapter.readHeadCiFailureDetails({ headSha: HEAD })).issues).toHaveLength(20);
  });

  it('fails closed to unknown: bad head, no transport, gh failure, malformed or no failing run', async () => {
    const unknown = (headSha: string) => ({ headSha, failureClass: 'unknown', issues: [] });
    expect(await adapterOver({}).readHeadCiFailureDetails({ headSha: 'nope' })).toEqual(unknown('nope'));
    expect(await new CiFailureDetailsAdapter().readHeadCiFailureDetails({ headSha: HEAD })).toEqual(unknown(HEAD));
    expect(await adapterOver({ '/check-runs?': { exitCode: 1, stdout: '' } }).readHeadCiFailureDetails({ headSha: HEAD })).toEqual(unknown(HEAD));
    expect(await adapterOver({ '/check-runs?': { exitCode: 0, stdout: '{' } }).readHeadCiFailureDetails({ headSha: HEAD })).toEqual(unknown(HEAD));
    expect(await adapterOver({ '/check-runs?': runs([{ id: 1, name: 'ci', conclusion: 'success' }]) }).readHeadCiFailureDetails({ headSha: HEAD })).toEqual(unknown(HEAD));
    const throwing = new CiFailureDetailsAdapter({ owner: 'o', repo: 'r', runGh: async () => { throw new Error('boom'); } });
    expect(await throwing.readHeadCiFailureDetails({ headSha: HEAD })).toEqual(unknown(HEAD));
  });

  it('a full page of check runs cannot prove quality-only and reads unknown', async () => {
    const page = Array.from({ length: 100 }, (_, index) => ({ id: index + 10, name: `c${index}`, conclusion: 'success' }));
    const adapter = adapterOver({ '/check-runs?': runs(page) });
    expect((await adapter.readHeadCiFailureDetails({ headSha: HEAD })).failureClass).toBe('unknown');
  });
});

describe('ciIssueFindingsOf', () => {
  it('numbers the issues, drops a secret-shaped one and an unrenderable path, and keeps the rest', () => {
    const findings = ciIssueFindingsOf([
      { rule: 'S1', filePath: 'src/a.ts', line: 3, message: 'fine' },
      { rule: 'S2', filePath: null, line: 4, message: 'token ghp_abcdefghijklmnopqrstuvwxyz0123456789' },
      { rule: '', filePath: '../escape.ts', line: 5, message: 'bad path' },
    ]);
    expect(findings).toEqual([
      { findingId: 'ci-1', severity: 'major', filePath: 'src/a.ts', line: 3, summary: '[S1] fine' },
      { findingId: 'ci-2', severity: 'major', filePath: null, line: null, summary: 'bad path' },
    ]);
  });
});
