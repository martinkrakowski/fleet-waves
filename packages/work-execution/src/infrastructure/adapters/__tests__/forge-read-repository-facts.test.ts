// ForgeReadAdapter's read-only repository visibility and documented-package
// reads. Both answers are untrusted serialised text from one gh api call;
// a partial or unreadable answer is unavailable with a fixed code, never a
// guess and never a shorter list.

import { afterEach, describe, expect, it, vi } from 'vitest';

import type { GhInvocationResult } from '../ForgeActionAdapter.adapter.js';
import type { MergeRuleReadUnavailableReason } from '../../../application/ports/out/ForgeReadPort.out-port.js';
import { ForgeReadAdapter, type ForgeReadAdapterOptions } from '../ForgeReadAdapter.adapter.js';

const SHA = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
const OTHER_SHA = 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';

const VISIBILITY_JQ = '{visibility: .visibility}';
// Four backslashes in this source text become two in the filter, which jq
// decodes to the regex escape `\.` before `md`.
const TREES_JQ =
  '{truncated: .truncated, paths: [.tree[] | select(.type == "blob" and (.path | test("^(packages|apps)/[^/]+/(README\\\\.md|docs/.+)$"))) | .path]}';

function ok(stdout: string): GhInvocationResult {
  return { exitCode: 0, stdout, stderr: '' };
}

function makeAdapter(options: Partial<ForgeReadAdapterOptions> = {}): ForgeReadAdapter {
  return new ForgeReadAdapter({
    owner: 'fleet',
    repo: 'fleet-v2',
    runGh: async () => ok(''),
    ...options,
  });
}

function makeSequentialRunGh(results: readonly GhInvocationResult[]) {
  const calls: (readonly string[])[] = [];
  let index = 0;
  const runGh = async (args: readonly string[]) => {
    calls.push(args);
    const next = results[index];
    index += 1;
    if (next === undefined) {
      throw new Error('unexpected extra gh call');
    }
    return next;
  };
  return { calls, runGh };
}

describe('ForgeReadAdapter repository facts', () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('tells a public repository from a private one', async () => {
    const { calls, runGh } = makeSequentialRunGh([
      ok('{"visibility":"public"}'),
      ok('{"visibility":"private"}'),
      ok('{"visibility":"internal"}'),
    ]);
    const adapter = makeAdapter({ runGh });

    expect(await adapter.readRepositoryVisibility({})).toEqual({ outcome: 'found', visibility: 'public' });
    expect(await adapter.readRepositoryVisibility({})).toEqual({ outcome: 'found', visibility: 'private' });
    expect(await adapter.readRepositoryVisibility({})).toEqual({ outcome: 'found', visibility: 'private' });
    const visibilityCall = ['api', 'repos/fleet/fleet-v2', '--jq', VISIBILITY_JQ];
    expect(calls).toEqual([visibilityCall, visibilityCall, visibilityCall]);

    const override = makeSequentialRunGh([ok('{"visibility":"public"}')]);
    expect(
      await makeAdapter({ runGh: override.runGh }).readRepositoryVisibility({
        repository: { owner: 'other', repo: 'place' },
      }),
    ).toEqual({ outcome: 'found', visibility: 'public' });
    expect(override.calls).toEqual([['api', 'repos/other/place', '--jq', VISIBILITY_JQ]]);
  });

  it('lists each package with documentation once', async () => {
    const { calls, runGh } = makeSequentialRunGh([
      ok(
        JSON.stringify({
          truncated: false,
          paths: [
            'packages/core/README.md',
            'apps/web/docs/nested/guide.md',
            'packages/core/docs/guide.md',
            'packages/core/README.md',
          ],
        }),
      ),
      ok('{"truncated":false,"paths":[]}'),
    ]);
    const adapter = makeAdapter({ runGh });

    expect(await adapter.listDocumentedPackages({ atSha: SHA })).toEqual({ outcome: 'found', packages: ['apps/web', 'packages/core'] });
    expect(await adapter.listDocumentedPackages({ atSha: SHA })).toEqual({ outcome: 'found', packages: [] });
    expect(calls).toHaveLength(2);
  });

  it('asks only for files of packages and apps', async () => {
    const { calls, runGh } = makeSequentialRunGh([
      ok('{"truncated":false,"paths":["packages/core/README.md"]}'),
      ok('{"truncated":false,"paths":[]}'),
    ]);
    const adapter = makeAdapter({ runGh });

    expect(await adapter.listDocumentedPackages({ atSha: SHA })).toEqual({ outcome: 'found', packages: ['packages/core'] });
    expect(
      await adapter.listDocumentedPackages({ atSha: OTHER_SHA, repository: { owner: 'other', repo: 'place' } }),
    ).toEqual({ outcome: 'found', packages: [] });
    expect(calls).toEqual([
      ['api', `repos/fleet/fleet-v2/git/trees/${SHA}?recursive=1`, '--jq', TREES_JQ],
      ['api', `repos/other/place/git/trees/${OTHER_SHA}?recursive=1`, '--jq', TREES_JQ],
    ]);
  });

  it('gives no package list from a cut tree', async () => {
    const { calls, runGh } = makeSequentialRunGh([
      ok('{"truncated":true,"paths":["packages/core/README.md"]}'),
      ok('{"paths":[]}'),
      ok('{"truncated":"false","paths":[]}'),
      ok('{"truncated":false,"paths":["packages/core/README.md"]}'),
    ]);
    const adapter = makeAdapter({ runGh });

    expect(await adapter.listDocumentedPackages({ atSha: SHA })).toEqual({ outcome: 'unavailable', reason: 'too-large' });
    expect(await adapter.listDocumentedPackages({ atSha: SHA })).toEqual({ outcome: 'unavailable', reason: 'unreadable-answer' });
    expect(await adapter.listDocumentedPackages({ atSha: SHA })).toEqual({ outcome: 'unavailable', reason: 'unreadable-answer' });
    expect(await adapter.listDocumentedPackages({ atSha: SHA })).toEqual({ outcome: 'found', packages: ['packages/core'] });
    expect(calls).toHaveLength(4);
  });

  it('gives no answer for an unreadable output', async () => {
    const badVisibility = '{"visibility":';
    const badTree = '{"truncated":';
    const aboveBound = ' '.repeat(1_048_577);
    const rows: readonly (readonly [string, string, string, MergeRuleReadUnavailableReason])[] = [
      ['text that does not parse', '{"visibility":', '{"truncated":', 'unreadable-answer'],
      ['empty text', '', '', 'unreadable-answer'],
      ['text above the bound', aboveBound, aboveBound, 'unreadable-answer'],
      ['null', 'null', 'null', 'unreadable-answer'],
      ['a missing field', '{}', '{"truncated":false}', 'unreadable-answer'],
      ['a field of the wrong type', '{"visibility":1}', '{"truncated":false,"paths":null}', 'unreadable-answer'],
      ['an element of the wrong type', badVisibility, '{"truncated":false,"paths":[1]}', 'unreadable-answer'],
      ['an unscreened path', badVisibility, '{"truncated":false,"paths":["../packages/core/README.md"]}', 'unreadable-answer'],
      ['an unexpected key', '{"visibility":"public","extra":true}', '{"truncated":false,"paths":[],"extra":true}', 'unreadable-answer'],
      ['a __proto__ key', '{"visibility":"public","__proto__":{"polluted":true}}', '{"truncated":false,"paths":[],"__proto__":{"polluted":true}}', 'unreadable-answer'],
      ['a constructor key', '{"visibility":"public","constructor":1}', '{"truncated":false,"paths":[],"constructor":1}', 'unreadable-answer'],
      ['a prototype key', '{"visibility":"public","prototype":1}', '{"truncated":false,"paths":[],"prototype":1}', 'unreadable-answer'],
      ['an array-like object where a list is expected', badVisibility, '{"truncated":false,"paths":{"0":"packages/core/README.md","length":1}}', 'unreadable-answer'],
      ['an unknown word for visibility', '{"visibility":"INTERNAL"}', badTree, 'unreadable-answer'],
    ];
    for (const [label, visibilityStdout, treeStdout, reason] of rows) {
      const visibility = makeAdapter({ runGh: async () => ok(visibilityStdout) });
      expect(await visibility.readRepositoryVisibility({}), label).toEqual({ outcome: 'unavailable', reason });
      const tree = makeAdapter({ runGh: async () => ok(treeStdout) });
      expect(await tree.listDocumentedPackages({ atSha: SHA }), label).toEqual({ outcome: 'unavailable', reason });
    }
  });

  it('refuses a short commit id without a call', async () => {
    const { calls, runGh } = makeSequentialRunGh([ok('{"truncated":false,"paths":["packages/core/README.md"]}')]);
    const adapter = makeAdapter({ runGh });

    for (const atSha of ['abc', SHA.toUpperCase(), '', 'z'.repeat(40)]) {
      expect(await adapter.listDocumentedPackages({ atSha })).toEqual({ outcome: 'unavailable', reason: 'invalid-request' });
    }
    expect(calls).toEqual([]);
    expect(await adapter.listDocumentedPackages({ atSha: SHA })).toEqual({ outcome: 'found', packages: ['packages/core'] });
    expect(calls).toEqual([['api', `repos/fleet/fleet-v2/git/trees/${SHA}?recursive=1`, '--jq', TREES_JQ]]);
  });

  it('answers forge-failed for a failed command', async () => {
    const { calls, runGh } = makeSequentialRunGh([
      { exitCode: 1, stdout: '', stderr: 'gh: Not Found (HTTP 404)' },
      { exitCode: 1, stdout: '', stderr: 'gh: Not Found (HTTP 404)' },
      ok('{"visibility":"private"}'),
      ok('{"truncated":false,"paths":["apps/web/README.md"]}'),
    ]);
    const adapter = makeAdapter({ runGh });

    expect(await adapter.readRepositoryVisibility({})).toEqual({ outcome: 'unavailable', reason: 'forge-failed' });
    expect(await adapter.listDocumentedPackages({ atSha: SHA })).toEqual({ outcome: 'unavailable', reason: 'forge-failed' });
    expect(await adapter.readRepositoryVisibility({})).toEqual({ outcome: 'found', visibility: 'private' });
    expect(await adapter.listDocumentedPackages({ atSha: SHA })).toEqual({ outcome: 'found', packages: ['apps/web'] });
    expect(calls).toEqual([
      ['api', 'repos/fleet/fleet-v2', '--jq', VISIBILITY_JQ],
      ['api', `repos/fleet/fleet-v2/git/trees/${SHA}?recursive=1`, '--jq', TREES_JQ],
      ['api', 'repos/fleet/fleet-v2', '--jq', VISIBILITY_JQ],
      ['api', `repos/fleet/fleet-v2/git/trees/${SHA}?recursive=1`, '--jq', TREES_JQ],
    ]);
  });

  it('answers timed-out and ignores a late answer', async () => {
    vi.useFakeTimers();
    const late: ((result: GhInvocationResult) => void)[] = [];
    let calls = 0;
    const adapter = makeAdapter({
      runGh: () => {
        calls += 1;
        return new Promise<GhInvocationResult>((resolve) => {
          late.push(resolve);
        });
      },
    });

    const visibilityPromise = adapter.readRepositoryVisibility({ timeoutMs: 10 });
    const packagesPromise = adapter.listDocumentedPackages({ atSha: SHA, timeoutMs: 10 });
    await vi.advanceTimersByTimeAsync(10);

    expect(await visibilityPromise).toEqual({ outcome: 'unavailable', reason: 'timed-out' });
    expect(await packagesPromise).toEqual({ outcome: 'unavailable', reason: 'timed-out' });
    expect(late).toHaveLength(2);
    for (const finish of late) finish(ok('{"visibility":"public"}'));
    await vi.advanceTimersByTimeAsync(100);
    expect(calls).toBe(2);

    vi.useRealTimers();
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => {
      unhandled.push(reason);
    };
    process.on('unhandledRejection', onUnhandled);
    try {
      const lateFailures: (() => void)[] = [];
      let failingCalls = 0;
      const failing = makeAdapter({
        runGh: () => {
          failingCalls += 1;
          if (failingCalls > 2) {
            return Promise.resolve(ok('{"visibility":"public"}'));
          }
          return new Promise<GhInvocationResult>((_resolve, reject) => {
            lateFailures.push(() => reject(new Error('late boom')));
          });
        },
      });
      expect(await failing.readRepositoryVisibility({ timeoutMs: 10 })).toEqual({ outcome: 'unavailable', reason: 'timed-out' });
      expect(await failing.listDocumentedPackages({ atSha: SHA, timeoutMs: 10 })).toEqual({ outcome: 'unavailable', reason: 'timed-out' });
      expect(lateFailures).toHaveLength(2);
      for (const fail of lateFailures) fail();
      await new Promise((resolve) => setImmediate(resolve));
      await new Promise((resolve) => setImmediate(resolve));
      expect(unhandled).toEqual([]);
      // A late result may change nothing: the next call reads anew.
      expect(await failing.readRepositoryVisibility({})).toEqual({ outcome: 'found', visibility: 'public' });
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  });
});
