/**
 * Verb schema tests. Every title states what its body asserts; each
 * refusal is checked against its exact `DecodeErrorCode`.
 */

import { describe, expect, it } from 'vitest';
import {
  GATE_JOB_REF_PATTERN,
  GATE_LIST_MAX_ENTRIES,
  GATE_LIST_STATES,
  GATE_POLL_STATES,
  VERB_NAMES,
  VERB_REGISTRY,
  decodeGateListArgs,
  decodeGateListResult,
  decodeGatePollArgs,
  decodeGatePollResult,
  decodeGateStartArgs,
  decodeGateStartResult,
  decodeHostProbeArgs,
  decodeHostProbeResult,
  INSPECTION_RULES_VERSION,
  decodeWorktreeInspectArgs,
  decodeWorktreeInspectResult,
  encodeBytes,
  lookupVerb,
} from '../index.js';

const JOB = 'a'.repeat(24);
const probeResult = () => ({ agentVersion: '1.2.3', protocolVersion: 1, worktreeRoots: ['/srv/wt'] });
const inspectArgs = () => ({ worktree: '/srv/wt/a', existsPaths: ['package.json', 'src/a.ts'] });
const inspectResult = () => ({
  head: 'abc123',
  status: encodeBytes(new TextEncoder().encode(' M a.ts\0?? b.ts\0')),
  exists: [true, false],
});
const pollResult = () => ({
  state: 'FINISHED',
  start: 10,
  deadline: 20,
  code: 0,
  ended: 15,
  mac: 'deadbeef',
});
const listEntry = () => ({ jobRef: `${JOB}-c1`, state: 'running', start: 1, deadline: 2, runId: 'run-1' });

type Decoder = (input: unknown) => { ok: boolean; code?: string };
const DECODERS: readonly (readonly [string, Decoder])[] = [
  ['host.probe args', decodeHostProbeArgs],
  ['host.probe result', decodeHostProbeResult],
  ['worktree.inspect args', decodeWorktreeInspectArgs],
  ['worktree.inspect result', decodeWorktreeInspectResult],
  ['gate.poll args', decodeGatePollArgs],
  ['gate.poll result', decodeGatePollResult],
  ['gate.list args', decodeGateListArgs],
  ['gate.list result', decodeGateListResult],
  ['gate.start args', decodeGateStartArgs],
  ['gate.start result', decodeGateStartResult],
];

function refused(result: { ok: boolean; code?: string }, code: string): void {
  expect(result.ok).toBe(false);
  expect(result.code).toBe(code);
}

function holey(items: unknown[], index: number): unknown[] {
  const copy = [...items];
  delete copy[index];
  return copy;
}

describe('verb registry', () => {
  it('registers the four reading verbs as read and gate.start and lane.dispatch as write', () => {
    expect([...VERB_REGISTRY.keys()].sort()).toEqual([...VERB_NAMES].sort());
    for (const name of VERB_NAMES) {
      const definition = lookupVerb(name);
      expect(definition?.name).toBe(name);
      expect(definition?.verbClass).toBe(name === 'gate.start' || name === 'lane.dispatch' ? 'write' : 'read');
      expect(typeof definition?.decodeArgs).toBe('function');
      expect(typeof definition?.decodeResult).toBe('function');
    }
  });

  it('routes each verb to its own decoders', () => {
    expect(lookupVerb('host.probe')?.decodeResult(probeResult()).ok).toBe(true);
    expect(lookupVerb('worktree.inspect')?.decodeArgs(inspectArgs()).ok).toBe(true);
    expect(lookupVerb('gate.poll')?.decodeArgs({ jobRef: `${JOB}-install` }).ok).toBe(true);
    expect(lookupVerb('gate.list')?.decodeArgs({ prefixes: [JOB] }).ok).toBe(true);
    refused(lookupVerb('gate.poll')?.decodeArgs(inspectArgs()) ?? { ok: true }, 'unknown-key');
  });

  it('lookupVerb returns undefined for unknown and prototype keys', () => {
    for (const name of ['nope', '__proto__', 'constructor', 'toString', 'hasOwnProperty', '', 'Host.probe', 5, null, undefined, {}]) {
      expect(lookupVerb(name)).toBeUndefined();
    }
  });
});

describe('host.probe', () => {
  it('accepts empty args and a well-formed result', () => {
    expect(decodeHostProbeArgs({})).toEqual({ ok: true, value: {} });
    expect(decodeHostProbeResult(probeResult())).toEqual({ ok: true, value: probeResult() });
    expect(decodeHostProbeResult({ ...probeResult(), worktreeRoots: [] }).ok).toBe(true);
  });

  it('refuses args that carry any key', () => {
    refused(decodeHostProbeArgs({ x: 1 }), 'unknown-key');
  });

  it('refuses a bad agentVersion, protocolVersion, or worktreeRoots entry', () => {
    refused(decodeHostProbeResult({ ...probeResult(), agentVersion: '' }), 'invalid-field');
    refused(decodeHostProbeResult({ ...probeResult(), agentVersion: 'x'.repeat(129) }), 'invalid-field');
    expect(decodeHostProbeResult({ ...probeResult(), agentVersion: 'x'.repeat(128) }).ok).toBe(true);
    for (const protocolVersion of [0, -1, 1.5, 2 ** 53, '1', null]) {
      refused(decodeHostProbeResult({ ...probeResult(), protocolVersion }), 'invalid-field');
    }
    for (const root of ['', 'rel/path', '/a\0b', 5]) {
      refused(decodeHostProbeResult({ ...probeResult(), worktreeRoots: [root] }), 'invalid-field');
    }
    refused(decodeHostProbeResult({ ...probeResult(), worktreeRoots: Array.from({ length: 65 }, () => '/a') }), 'invalid-field');
    expect(decodeHostProbeResult({ ...probeResult(), worktreeRoots: Array.from({ length: 64 }, () => '/a') }).ok).toBe(true);
    refused(decodeHostProbeResult({ protocolVersion: 1, worktreeRoots: [] }), 'invalid-field');
  });
});

describe('worktree.inspect', () => {
  it('accepts well-formed args and returns raw status bytes in a result', () => {
    expect(decodeWorktreeInspectArgs(inspectArgs())).toEqual({ ok: true, value: inspectArgs() });
    const result = decodeWorktreeInspectResult(inspectResult());
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(new TextDecoder().decode(result.value.status)).toBe(' M a.ts\0?? b.ts\0');
    expect(result.value.head).toBe('abc123');
    expect(result.value.exists).toEqual([true, false]);
  });

  it('worktree.inspect args carry the inspection rules, and refuse any other number', () => {
    const args = { ...inspectArgs(), rules: INSPECTION_RULES_VERSION };
    expect(decodeWorktreeInspectArgs(args)).toEqual({ ok: true, value: args });
    for (const rules of [INSPECTION_RULES_VERSION - 1, INSPECTION_RULES_VERSION + 1, String(INSPECTION_RULES_VERSION), null]) {
      refused(decodeWorktreeInspectArgs({ ...inspectArgs(), rules }), 'invalid-field');
    }
  });

  it('worktree.inspect args refuse a relative worktree path', () => {
    for (const worktree of ['rel/wt', '', './wt', '/srv/a\0b', 5]) {
      refused(decodeWorktreeInspectArgs({ ...inspectArgs(), worktree }), 'invalid-field');
    }
  });

  it('worktree.inspect args refuse an existsPaths entry that is absolute or contains a dot-dot segment', () => {
    for (const path of ['/etc/passwd', '..', 'a/../b', '.', 'a/./b', '../x', 'a/..', '', 'a\\b', 'a\0b', 'C:/x', 'c:x']) {
      refused(decodeWorktreeInspectArgs({ ...inspectArgs(), existsPaths: [path] }), 'invalid-field');
    }
    expect(decodeWorktreeInspectArgs({ ...inspectArgs(), existsPaths: ['a..b', '..a/b', '.hidden'] }).ok).toBe(true);
  });

  it('worktree.inspect args refuse more than 256 existsPaths', () => {
    const many = (count: number) => Array.from({ length: count }, (_, index) => `f${index}`);
    refused(decodeWorktreeInspectArgs({ ...inspectArgs(), existsPaths: many(257) }), 'invalid-field');
    expect(decodeWorktreeInspectArgs({ ...inspectArgs(), existsPaths: many(256) }).ok).toBe(true);
  });

  it('worktree.inspect result refuses status with bytes-mismatch', () => {
    refused(decodeWorktreeInspectResult({ ...inspectResult(), status: { bytes: 1, b64: 'AAAA' } }), 'bytes-mismatch');
    refused(decodeWorktreeInspectResult({ ...inspectResult(), status: { bytes: 3, b64: '!!!!' } }), 'bytes-mismatch');
    refused(decodeWorktreeInspectResult({ ...inspectResult(), status: 'raw' }), 'invalid-field');
  });

  it('worktree.inspect result refuses interpreted fields, an empty head, and bad exists', () => {
    refused(decodeWorktreeInspectResult({ ...inspectResult(), dirty: true }), 'unknown-key');
    refused(decodeWorktreeInspectResult({ ...inspectResult(), head: '' }), 'invalid-field');
    refused(decodeWorktreeInspectResult({ ...inspectResult(), exists: [1] }), 'invalid-field');
    refused(decodeWorktreeInspectResult({ ...inspectResult(), exists: Array.from({ length: 257 }, () => true) }), 'invalid-field');
    expect(decodeWorktreeInspectResult({ ...inspectResult(), exists: Array.from({ length: 256 }, () => true) }).ok).toBe(true);
  });
});

describe('gate.poll', () => {
  it('accepts <24 hex>-c<N> and <24 hex>-install job references', () => {
    for (const jobRef of [`${JOB}-c0`, `${JOB}-c999999`, `${JOB}-install`]) {
      expect(decodeGatePollArgs({ jobRef })).toEqual({ ok: true, value: { jobRef } });
    }
  });

  it('gate.poll args refuse a jobRef that is not <24 hex>-c<N> or <24 hex>-install', () => {
    const bad = [
      '',
      JOB,
      `${JOB}-c`,
      `${JOB}-c1234567`,
      `${JOB}-cx`,
      `${JOB}-installer`,
      `${JOB}-install\n`,
      `${'A'.repeat(24)}-c1`,
      `${'a'.repeat(23)}-c1`,
      `${'a'.repeat(25)}-c1`,
      `../${JOB}-c1`,
      `${JOB}-c1/..`,
    ];
    for (const jobRef of bad) {
      expect(GATE_JOB_REF_PATTERN.test(jobRef)).toBe(false);
      refused(decodeGatePollArgs({ jobRef }), 'invalid-field');
    }
    refused(decodeGatePollArgs({ jobRef: 5 }), 'invalid-field');
    refused(decodeGatePollArgs({}), 'invalid-field');
  });

  it('accepts every state in the closed set with raw facts, including a null-filled result', () => {
    for (const state of GATE_POLL_STATES) {
      expect(decodeGatePollResult({ ...pollResult(), state }).ok).toBe(true);
    }
    const nulls = { state: 'NOTOOLS', start: null, deadline: null, code: null, ended: null, mac: null };
    expect(decodeGatePollResult(nulls)).toEqual({ ok: true, value: nulls });
    expect(decodeGatePollResult(pollResult())).toEqual({ ok: true, value: pollResult() });
  });

  it('gate.poll result refuses a state outside the closed set', () => {
    for (const state of ['running', 'finished', 'UNKNOWN', '', null, 5]) {
      refused(decodeGatePollResult({ ...pollResult(), state }), 'invalid-field');
    }
  });

  it('gate.poll result refuses out-of-range numbers and bad mac values', () => {
    for (const field of ['start', 'deadline', 'ended']) {
      for (const value of [-1, 1.5, 2 ** 53, '1', Number.NaN]) {
        refused(decodeGatePollResult({ ...pollResult(), [field]: value }), 'invalid-field');
      }
    }
    for (const code of [-1, 256, 1.5, '0']) {
      refused(decodeGatePollResult({ ...pollResult(), code }), 'invalid-field');
    }
    expect(decodeGatePollResult({ ...pollResult(), code: 255 }).ok).toBe(true);
    for (const mac of ['', 'x'.repeat(65), 5]) {
      refused(decodeGatePollResult({ ...pollResult(), mac }), 'invalid-field');
    }
    expect(decodeGatePollResult({ ...pollResult(), mac: 'x'.repeat(64) }).ok).toBe(true);
    refused(decodeGatePollResult({ ...pollResult(), verified: true }), 'unknown-key');
  });
});

describe('gate.list', () => {
  it('accepts well-formed args and results', () => {
    expect(decodeGateListArgs({ prefixes: [JOB, 'b'.repeat(24)] }).ok).toBe(true);
    expect(decodeGateListArgs({ prefixes: [] }).ok).toBe(true);
    const entries = GATE_LIST_STATES.map((state) => ({ ...listEntry(), state }));
    expect(decodeGateListResult({ entries, truncated: false, skipped: 0 })).toEqual({ ok: true, value: { entries, truncated: false, skipped: 0 } });
    expect(decodeGateListResult({ entries: [{ ...listEntry(), runId: null }] }).ok).toBe(true);
  });

  it('refuses prefixes that are not 24 lowercase hex characters, or too many', () => {
    for (const prefix of ['', 'a'.repeat(23), 'a'.repeat(25), 'A'.repeat(24), 5]) {
      refused(decodeGateListArgs({ prefixes: [prefix] }), 'invalid-field');
    }
    const many = (count: number) => Array.from({ length: count }, () => JOB);
    refused(decodeGateListArgs({ prefixes: many(GATE_LIST_MAX_ENTRIES + 1) }), 'invalid-field');
    expect(decodeGateListArgs({ prefixes: many(GATE_LIST_MAX_ENTRIES) }).ok).toBe(true);
  });

  it('gate.list result refuses more than 512 entries', () => {
    const many = (count: number) => Array.from({ length: count }, () => listEntry());
    refused(decodeGateListResult({ entries: many(513) }), 'invalid-field');
    expect(decodeGateListResult({ entries: many(512) }).ok).toBe(true);
  });

  it('gate.list result refuses an entry with a state outside the closed set or bad fields', () => {
    for (const state of ['RUNNING', 'timeout', '', null]) {
      refused(decodeGateListResult({ entries: [{ ...listEntry(), state }] }), 'invalid-field');
    }
    refused(decodeGateListResult({ entries: [{ ...listEntry(), jobRef: '' }] }), 'invalid-field');
    refused(decodeGateListResult({ entries: [{ ...listEntry(), jobRef: 'x'.repeat(129) }] }), 'invalid-field');
    refused(decodeGateListResult({ entries: [{ ...listEntry(), runId: '' }] }), 'invalid-field');
    refused(decodeGateListResult({ entries: [{ ...listEntry(), start: -1 }] }), 'invalid-field');
    refused(decodeGateListResult({ entries: [{ ...listEntry(), deadline: 1.5 }] }), 'invalid-field');
    refused(decodeGateListResult({ entries: [{ ...listEntry(), mac: 'x' }] }), 'unknown-key');
    refused(decodeGateListResult({ entries: ['x'] }), 'invalid-field');
    refused(decodeGateListResult({ entries: [[]] }), 'invalid-field');
  });
});

describe('shared decoder refusals', () => {
  it('refuses null and primitive inputs for every verb decoder', () => {
    for (const [, decode] of DECODERS) {
      for (const input of [null, undefined, 1, 'x', true, 1n, Symbol('s')]) {
        refused(decode(input), 'not-an-object');
      }
    }
  });

  it('refuses Proxy and array-like inputs without invoking traps', () => {
    const trap = () => {
      throw new Error('trap invoked');
    };
    const handler: ProxyHandler<object> = {
      get: trap,
      getOwnPropertyDescriptor: trap,
      ownKeys: trap,
      getPrototypeOf: trap,
      has: trap,
    };
    for (const [, decode] of DECODERS) {
      refused(decode(new Proxy({}, handler)), 'not-an-object');
      refused(decode([]), 'not-an-object');
      refused(decode(Object.create({ jobRef: 'x' })), 'not-an-object');
      refused(decode(new Date()), 'not-an-object');
      refused(decode({ length: 1, 0: 'x' }), 'not-an-object');
    }
    refused(decodeGatePollArgs({ jobRef: new Proxy({}, handler) }), 'invalid-field');
    refused(decodeWorktreeInspectArgs({ ...inspectArgs(), existsPaths: new Proxy([], handler) }), 'invalid-field');
    refused(decodeGateListResult({ entries: [new Proxy({}, handler)] }), 'invalid-field');
  });

  it('refuses object with throwing getter without calling it', () => {
    let called = false;
    const getter = {
      get() {
        called = true;
        throw new Error('getter invoked');
      },
    };
    const enumerable = Object.defineProperty({}, 'jobRef', { ...getter, enumerable: true });
    const hidden = Object.defineProperty({}, 'jobRef', { ...getter, enumerable: false });
    refused(decodeGatePollArgs(enumerable), 'invalid-field');
    refused(decodeGatePollArgs(hidden), 'invalid-field');
    refused(decodeWorktreeInspectArgs(Object.defineProperty({ existsPaths: [] }, 'worktree', { ...getter, enumerable: true })), 'invalid-field');
    refused(decodeGateListResult({ entries: [Object.defineProperty({}, 'jobRef', { ...getter, enumerable: true })] }), 'invalid-field');
    refused(decodeHostProbeResult(Object.defineProperty({ ...probeResult() }, 'agentVersion', { ...getter, enumerable: true })), 'invalid-field');
    expect(called).toBe(false);
  });

  it('refuses unknown keys, interpreted fields such as dirty, and __proto__', () => {
    refused(decodeHostProbeArgs({ extra: 1 }), 'unknown-key');
    refused(decodeHostProbeResult({ ...probeResult(), extra: 1 }), 'unknown-key');
    refused(decodeWorktreeInspectArgs({ ...inspectArgs(), extra: 1 }), 'unknown-key');
    refused(decodeWorktreeInspectResult({ ...inspectResult(), dirty: false }), 'unknown-key');
    refused(decodeGatePollArgs({ jobRef: `${JOB}-c1`, extra: 1 }), 'unknown-key');
    refused(decodeGateListArgs({ prefixes: [], extra: 1 }), 'unknown-key');
    refused(decodeGateListResult({ entries: [], extra: 1 }), 'unknown-key');
    for (const key of ['constructor', 'prototype']) {
      refused(decodeGatePollArgs({ jobRef: `${JOB}-c1`, [key]: 1 }), 'unknown-key');
    }
    refused(decodeGatePollArgs(JSON.parse(`{"jobRef":"${JOB}-c1","__proto__":{"x":1}}`)), 'unknown-key');
    refused(decodeHostProbeArgs(JSON.parse('{"__proto__":{}}')), 'unknown-key');
    refused(decodeGatePollArgs({ jobRef: `${JOB}-c1`, [Symbol('s')]: 1 }), 'invalid-field');
  });

  it('refuses non-array and sparse array', () => {
    refused(decodeHostProbeResult({ ...probeResult(), worktreeRoots: '/a' }), 'invalid-field');
    refused(decodeHostProbeResult({ ...probeResult(), worktreeRoots: holey(['/a', '/b'], 0) }), 'invalid-field');
    refused(decodeWorktreeInspectArgs({ ...inspectArgs(), existsPaths: 'a' }), 'invalid-field');
    refused(decodeWorktreeInspectArgs({ ...inspectArgs(), existsPaths: { 0: 'a', length: 1 } }), 'invalid-field');
    refused(decodeWorktreeInspectArgs({ ...inspectArgs(), existsPaths: holey(['a', 'b'], 1) }), 'invalid-field');
    refused(decodeWorktreeInspectResult({ ...inspectResult(), exists: null }), 'invalid-field');
    refused(decodeWorktreeInspectResult({ ...inspectResult(), exists: holey([true, false], 0) }), 'invalid-field');
    refused(decodeGateListArgs({ prefixes: JOB }), 'invalid-field');
    refused(decodeGateListArgs({ prefixes: holey([JOB, JOB], 0) }), 'invalid-field');
    refused(decodeGateListResult({ entries: {} }), 'invalid-field');
    refused(decodeGateListResult({ entries: holey([listEntry(), listEntry()], 1) }), 'invalid-field');
  });

  it('refuses wrong primitive types', () => {
    refused(decodeHostProbeResult({ ...probeResult(), agentVersion: 1 }), 'invalid-field');
    refused(decodeHostProbeResult({ ...probeResult(), protocolVersion: '1' }), 'invalid-field');
    refused(decodeWorktreeInspectArgs({ ...inspectArgs(), worktree: 1 }), 'invalid-field');
    refused(decodeWorktreeInspectArgs({ ...inspectArgs(), existsPaths: [1] }), 'invalid-field');
    refused(decodeWorktreeInspectResult({ ...inspectResult(), head: 1 }), 'invalid-field');
    refused(decodeWorktreeInspectResult({ ...inspectResult(), exists: ['true'] }), 'invalid-field');
    refused(decodeGatePollArgs({ jobRef: 1 }), 'invalid-field');
    refused(decodeGatePollResult({ ...pollResult(), start: '10' }), 'invalid-field');
    refused(decodeGateListArgs({ prefixes: [1] }), 'invalid-field');
    refused(decodeGateListResult({ entries: [{ ...listEntry(), start: '1' }] }), 'invalid-field');
  });

  it('returns a snapshot that later mutation of the input cannot change', () => {
    const input = { ...probeResult(), worktreeRoots: ['/a'] };
    const result = decodeHostProbeResult(input);
    input.worktreeRoots.push('/b');
    expect(result.ok && result.value.worktreeRoots).toEqual(['/a']);
  });
});
