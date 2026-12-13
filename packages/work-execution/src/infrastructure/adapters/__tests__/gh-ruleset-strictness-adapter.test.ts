// Strictness mapping for GhForgeRulesetReadAdapter: true needs one strict
// source; false needs both sources known not strict; all else is unknown.

import { describe, expect, it } from 'vitest';

import type { GhInvocationResult } from '../ForgeActionAdapter.adapter.js';
import { GhForgeRulesetReadAdapter, RULES_PAGE_SIZE } from '../GhForgeRulesetReadAdapter.adapter.js';

const NOW = Date.parse('2026-12-12T12:00:00.000Z');
const REQUEST = {
  repository: { owner: 'acme', repo: 'widgets' },
  baseBranch: 'main',
  deadlineIso: '2026-12-12T12:01:00.000Z',
};
const ok = (body: unknown): GhInvocationResult => ({ exitCode: 0, stdout: JSON.stringify(body), stderr: '' });
const fail = (body: unknown): GhInvocationResult => ({ exitCode: 1, stdout: JSON.stringify(body), stderr: 'SECRET-STDERR' });
const rule = (strict: unknown, extra: object = {}) => ({
  type: 'required_status_checks',
  parameters: { strict_required_status_checks_policy: strict },
  ...extra,
});
const NOT_PROTECTED = fail({ message: 'Branch not protected', status: '404' });
const PROT_NOT_STRICT = ok({ url: 'u', required_status_checks: { strict: false } });

type Step = GhInvocationResult | Error | 'hang';

function make(rules: Step, protection: Step, opts: { clock?: () => number } = {}) {
  const calls: (readonly string[])[] = [];
  const adapter = new GhForgeRulesetReadAdapter({
    now: opts.clock ?? (() => NOW),
    timeoutMs: 50,
    runGh: async (args) => {
      calls.push(args);
      const step = args[1].includes('/rules/branches/') ? rules : protection;
      if (step === 'hang') return new Promise<GhInvocationResult>(() => undefined);
      if (step instanceof Error) throw step;
      return step;
    },
  });
  return { adapter, calls };
}

const read = (r: Step, p: Step) => make(r, p).adapter.readBranchUpToDateRequired(REQUEST);
const value = async (r: Step, p: Step) => {
  const res = await read(r, p);
  return res.status === 'read' ? res.branchUpToDateRequired : res.reason;
};

describe('GhForgeRulesetReadAdapter strictness', () => {
  it('ruleset strict true is true even when classic is unreadable', async () => {
    const { adapter, calls } = make(ok([rule(true)]), new Error('x'));
    expect(await adapter.readBranchUpToDateRequired(REQUEST)).toEqual({ status: 'read', branchUpToDateRequired: true });
    expect(calls).toHaveLength(1);
  });
  it('ruleset not strict plus classic 404 Branch not protected is false', async () => {
    expect(await value(ok([rule(false)]), NOT_PROTECTED)).toBe(false);
  });
  it('no rules (clean empty array) plus classic not strict is false', async () => {
    expect(await value(ok([]), PROT_NOT_STRICT)).toBe(false);
  });
  it('evaluate-only strict ruleset is not returned, so false (accepted)', async () => {
    expect(await value(ok([{ type: 'pull_request', parameters: {} }]), NOT_PROTECTED)).toBe(false);
  });
  it('classic strict true is true', async () => {
    expect(await value(ok([]), ok({ url: 'u', required_status_checks: { strict: true } }))).toBe(true);
  });
  it('org-source strict rule is true', async () => {
    expect(await value(ok([rule(true, { ruleset_source_type: 'Organization', ruleset_id: 3 })]), NOT_PROTECTED)).toBe(true);
  });
  it('two rules with one strict is true', async () => {
    expect(await value(ok([rule(false), rule(true)]), NOT_PROTECTED)).toBe(true);
  });
  it('classic 200 with null checks and a url is not strict; without url is unknown', async () => {
    expect(await value(ok([]), ok({ url: 'u', required_status_checks: null }))).toBe(false);
    expect(await value(ok([]), ok({ required_status_checks: null }))).toBe('unknown');
    expect(await value(ok([]), ok({ url: 'u' }))).toBe(false);
  });
  it('classic 403 or other 404 is unknown, never false', async () => {
    expect(await value(ok([]), fail({ message: 'Forbidden', status: '403' }))).toBe('unknown');
    expect(await value(ok([]), fail({ message: 'Not Found', status: '404' }))).toBe('unknown');
  });
  it('Branch not protected needs exact message, status 404, non-zero exit and stdout only', async () => {
    expect(await value(ok([]), fail({ message: 'Branch not protected (maybe)', status: '404' }))).toBe('unknown');
    expect(await value(ok([]), fail({ message: 'Branch not protected', status: 404 }))).toBe('unknown');
    expect(await value(ok([]), ok({ message: 'Branch not protected', status: '404' }))).toBe('unknown');
    expect(await value(ok([]), { exitCode: 1, stdout: '', stderr: 'Branch not protected {"status":"404"}' })).toBe('unknown');
  });
  it('rules unreadable plus classic not strict is unknown', async () => {
    expect(await value(fail({ message: 'x' }), NOT_PROTECTED)).toBe('unknown');
    expect(await value(new Error('boom'), NOT_PROTECTED)).toBe('unknown');
  });
  it('rules unreadable plus classic strict is true', async () => {
    expect(await value(fail({ message: 'x' }), ok({ url: 'u', required_status_checks: { strict: true } }))).toBe(true);
  });
  it('rules malformed, non-array, empty stdout, oversize are unknown', async () => {
    expect(await value({ exitCode: 0, stdout: '{nope', stderr: '' }, NOT_PROTECTED)).toBe('unknown');
    expect(await value(ok({ message: 'x' }), NOT_PROTECTED)).toBe('unknown');
    expect(await value({ exitCode: 0, stdout: '  ', stderr: '' }, NOT_PROTECTED)).toBe('unknown');
    expect(await value({ exitCode: 0, stdout: ' '.repeat(1_048_577) + '[]', stderr: '' }, NOT_PROTECTED)).toBe('unknown');
    expect(await value(ok([{ type: 'required_status_checks', parameters: {} }]), NOT_PROTECTED)).toBe('unknown');
    expect(await value(ok([5]), NOT_PROTECTED)).toBe('unknown');
  });
  it('a full page of rules is unknown (possible truncation)', async () => {
    const page = Array.from({ length: RULES_PAGE_SIZE }, () => ({ type: 'deletion' }));
    expect(await value(ok(page), NOT_PROTECTED)).toBe('unknown');
  });
  it('timeout is unknown', async () => {
    expect(await value('hang', NOT_PROTECTED)).toBe('unknown');
  });
  it('budget running out between the two calls is unknown, not refused', async () => {
    let reads = 0;
    const { adapter, calls } = make(ok([]), NOT_PROTECTED, { clock: () => (++reads <= 2 ? NOW : NOW + 59_000) });
    const res = await adapter.readBranchUpToDateRequired(REQUEST);
    expect(res).toMatchObject({ status: 'read', branchUpToDateRequired: 'unknown', reason: 'budget-exhausted' });
    expect(calls).toHaveLength(1);
  });
});

describe('GhForgeRulesetReadAdapter refusals and shape', () => {
  it.each([
    ['owner', { ...REQUEST, repository: { owner: '..', repo: 'w' } }],
    ['repo', { ...REQUEST, repository: { owner: 'a', repo: 'a/b' } }],
    ['branch dots', { ...REQUEST, baseBranch: 'a..b' }],
    ['branch dash', { ...REQUEST, baseBranch: '-x' }],
    ['branch lone surrogate', { ...REQUEST, baseBranch: 'a\ud800b' }],
    ['branch space', { ...REQUEST, baseBranch: 'a b' }],
    ['not an object', null],
  ])('refuses invalid %s without calling gh', async (_n, req) => {
    const { adapter, calls } = make(ok([]), NOT_PROTECTED);
    expect(await adapter.readBranchUpToDateRequired(req as never)).toEqual({ status: 'refused', reason: 'invalid-request' });
    expect(calls).toHaveLength(0);
  });
  it('refuses bad deadline, exhausted budget and missing delegate', async () => {
    const { adapter, calls } = make(ok([]), NOT_PROTECTED);
    expect(await adapter.readBranchUpToDateRequired({ ...REQUEST, deadlineIso: 'nope' })).toEqual({ status: 'refused', reason: 'invalid-deadline' });
    expect(await adapter.readBranchUpToDateRequired({ ...REQUEST, deadlineIso: '2026-12-12T12:00:01.000Z' })).toEqual({ status: 'refused', reason: 'budget-exhausted' });
    expect(calls).toHaveLength(0);
    expect(await new GhForgeRulesetReadAdapter().readBranchUpToDateRequired(REQUEST)).toEqual({ status: 'refused', reason: 'not-configured' });
  });
  it('uses two read-only GET paths with encoded branch and no fields', async () => {
    const { adapter, calls } = make(ok([]), NOT_PROTECTED);
    await adapter.readBranchUpToDateRequired({ ...REQUEST, baseBranch: 'release/1.x#a' });
    expect(calls).toEqual([
      ['api', 'repos/acme/widgets/rules/branches/release/1.x%23a?per_page=100'],
      ['api', 'repos/acme/widgets/branches/release/1.x%23a/protection'],
    ]);
  });
  it('never echoes forge or error text, and never throws on hostile requests', async () => {
    const res = await read(fail({ message: 'TOKEN-MARKER' }), { exitCode: 1, stdout: 'TOKEN-MARKER', stderr: 'TOKEN-MARKER' });
    expect(JSON.stringify(res)).not.toContain('MARKER');
    const hostile = new Proxy({}, { get() { throw new Error('boom'); } });
    const { adapter } = make(ok([]), NOT_PROTECTED);
    await expect(adapter.readBranchUpToDateRequired(hostile as never)).resolves.toMatchObject({ status: 'read', branchUpToDateRequired: 'unknown' });
  });
});
