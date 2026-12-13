/** gate.start schema tests; each refusal is checked against its exact DecodeErrorCode. */

import { describe, expect, it } from 'vitest';
import { VERB_NAMES, VERB_REGISTRY, decodeGateStartArgs, decodeGateStartResult, lookupVerb } from '../index.js';

const args = () => ({
  repository: 'org/repo',
  worktree: '/srv/wt/a',
  command: 'yarn-test',
  jobRef: `${'a'.repeat(24)}-c1`,
  runId: 'run-1',
  timeoutSeconds: 600,
  key: 'f'.repeat(64),
});
const result = () => ({ state: 'RUNNING', start: 1, deadline: 2, code: null, ended: null, mac: null });

type R = { ok: boolean; code?: string };
function refused(r: R, code: string): void {
  expect(r.ok).toBe(false);
  expect(r.code).toBe(code);
}

describe('gate.start', () => {
  it('gate.start and lane.dispatch are the only verbs classed write', () => {
    const writes = VERB_NAMES.filter((n) => VERB_REGISTRY.get(n)?.verbClass === 'write');
    expect(writes).toEqual(['gate.start', 'lane.dispatch']);
    expect(lookupVerb('gate.start')?.decodeArgs(args()).ok).toBe(true);
    expect(lookupVerb('gate.start')?.decodeResult(result()).ok).toBe(true);
  });

  it('round-trips valid payloads and snapshots them', () => {
    const input = args();
    const decoded = decodeGateStartArgs(input);
    input.runId = 'changed';
    expect(decoded).toEqual({ ok: true, value: args() });
    const res = result();
    const decodedRes = decodeGateStartResult(res);
    res.state = 'DIED';
    expect(decodedRes).toEqual({ ok: true, value: result() });
  });

  it('refuses non-object, array-like, and Proxy inputs without invoking traps', () => {
    const trap = () => {
      throw new Error('trap invoked');
    };
    const proxy = new Proxy({}, { get: trap, getOwnPropertyDescriptor: trap, ownKeys: trap, getPrototypeOf: trap, has: trap });
    for (const decode of [decodeGateStartArgs, decodeGateStartResult]) {
      for (const input of [null, undefined, 1, 'x', true, [], proxy, Object.create({ command: 'x' }), new Date(), { length: 1, 0: 'x' }]) {
        refused(decode(input), 'not-an-object');
      }
    }
  });

  it('refuses argv and other unknown or prototype-polluting keys', () => {
    refused(decodeGateStartArgs({ ...args(), argv: ['sh'] }), 'unknown-key');
    refused(decodeGateStartArgs({ ...args(), env: {} }), 'unknown-key');
    refused(decodeGateStartArgs({ ...args(), shell: 'sh' }), 'unknown-key');
    for (const key of ['constructor', 'prototype']) refused(decodeGateStartArgs({ ...args(), [key]: 1 }), 'unknown-key');
    refused(decodeGateStartArgs(JSON.parse(`${JSON.stringify(args()).slice(0, -1)},"__proto__":{}}`)), 'unknown-key');
    refused(decodeGateStartResult({ ...result(), extra: 1 }), 'unknown-key');
    refused(decodeGateStartResult(JSON.parse('{"__proto__":{}}')), 'unknown-key');
  });

  it('refuses throwing getters and non-enumerable fields without invoking them', () => {
    let called = false;
    const getter = {
      get() {
        called = true;
        throw new Error('getter invoked');
      },
    };
    for (const enumerable of [true, false]) {
      refused(decodeGateStartArgs(Object.defineProperty({ ...args() }, 'command', { ...getter, enumerable })), 'invalid-field');
      refused(decodeGateStartResult(Object.defineProperty({ ...result() }, 'state', { ...getter, enumerable })), 'invalid-field');
    }
    expect(called).toBe(false);
  });

  it('refuses missing required fields', () => {
    for (const key of Object.keys(args())) {
      const input: Record<string, unknown> = args();
      delete input[key];
      refused(decodeGateStartArgs(input), 'invalid-field');
    }
  });

  it('refuses wrong primitive types and malformed field values', () => {
    const bad = (patch: Record<string, unknown>) => refused(decodeGateStartArgs({ ...args(), ...patch }), 'invalid-field');
    for (const key of ['repository', 'worktree', 'command', 'jobRef', 'runId', 'key']) bad({ [key]: 1 });
    bad({ timeoutSeconds: '600' });
    for (const command of ['', 'x'.repeat(129), 'yarn test', 'a;b', '-x', '/bin/sh', '..', 'a\n']) bad({ command });
    for (const repository of ['', 'x'.repeat(129), 'a\u0000b', 'a\nb', '../a', 'a/../b', '..']) bad({ repository });
    for (const worktree of ['rel/path', '/', 'a\u0000', '/a\u0000b']) bad({ worktree });
    for (const jobRef of ['', 'abc', `${'a'.repeat(24)}-x`, `${'A'.repeat(24)}-c1`]) bad({ jobRef });
    for (const runId of ['', '-x', 'a b', 'x'.repeat(129)]) bad({ runId });
    for (const timeoutSeconds of [0, -1, 1.5, 86_401, Number.NaN, Infinity]) bad({ timeoutSeconds });
    for (const key of ['', 'f'.repeat(63), 'f'.repeat(65), 'F'.repeat(64), 'g'.repeat(64)]) bad({ key });
  });

  it('refuses malformed gate.start result fields', () => {
    const bad = (patch: Record<string, unknown>) => refused(decodeGateStartResult({ ...result(), ...patch }), 'invalid-field');
    bad({ state: 'NOPE' });
    bad({ code: 256 });
    bad({ code: -1 });
    bad({ start: -1 });
    bad({ deadline: 1.5 });
    bad({ ended: '1' });
    bad({ mac: '' });
    bad({ mac: 'x'.repeat(65) });
  });

  it('accepts FINISHED results with exit codes 126 and 127 and a null mac', () => {
    for (const code of [126, 127]) {
      const finished = { state: 'FINISHED', start: 1, deadline: 2, code, ended: 2, mac: null };
      expect(decodeGateStartResult(finished)).toEqual({ ok: true, value: finished });
    }
  });

  it('a worktree path with dot segments, a doubled slash or a control character is refused', () => {
    const bad = (worktree: string) => refused(decodeGateStartArgs({ ...args(), worktree }), 'invalid-field');
    for (const worktree of ['/a//b', '//a', '/.', '/..', '/a/..', '/a/./b', '/a/../b', '/a/.', '/a\n', '/a\u007f', '/a\u0000', `/${'a'.repeat(1024)}`]) {
      bad(worktree);
    }
    for (const worktree of ['/a/.hidden', '/a/..b', '/a/b.c', `/${'a'.repeat(1023)}`]) {
      expect(decodeGateStartArgs({ ...args(), worktree })).toEqual({ ok: true, value: { ...args(), worktree } });
    }
  });

  it('a request carrying an argv field is refused', () => {
    for (const key of ['argv', 'env', 'shell', 'cwd', 'cmd']) {
      refused(decodeGateStartArgs({ ...args(), [key]: ['sh'] }), 'unknown-key');
    }
  });
});
