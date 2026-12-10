/**
 * DOC2b tests for the gate-host census domain: the allowlisted process classes, the oldest age, the load
 * averages, the excerpt's freedom from argv text, its survival through the doctor's evidence bundle, and
 * every typed refusal of hostile or malformed input.
 */

import { types } from 'node:util';

import { describe, expect, it } from 'vitest';

import { buildDoctorEvidenceBundle } from '../invariant-doctor.js';
import { formatGateHostCensusExcerpt, parseGateHostCensus } from '../gate-host-census.js';

const NOW = '2026-12-02T12:00:00.000Z';
const LOAD = '0.52 0.58 0.59 1/1234 5678\n';

function sshLines(count: number): string[] {
  return Array.from({ length: count }, (_, index) => `${100 + index} ssh -N -L 12345:127.0.0.1:54321 secret-host.internal`);
}

/** A sparse array: index 0 is a hole. */
function sparseSsh(): unknown[] {
  const holey: unknown[] = [];
  holey[1] = 'ssh';
  return holey;
}

function parsed(psText: string, loadAvgText = LOAD) {
  const result = parseGateHostCensus({ psText, loadAvgText }, types.isProxy);
  if (!result.ok) throw new Error(`expected a census, got ${result.reason}`);
  return result.census;
}

describe('parseGateHostCensus', () => {
  it('counts 767 ssh tunnel lines, finds the oldest age and keeps argv out of the excerpt', () => {
    const lines = sshLines(767);
    lines[300] = `7261 ssh -N -L 12345:127.0.0.1:54321 secret-host.internal`;
    const census = parsed(`${lines.join('\n')}\n`);
    expect(census.sshTunnels).toBe(767);
    expect(census.oldestMinutes).toBe(121);
    const excerpt = formatGateHostCensusExcerpt(census);
    expect(excerpt).toBe('census sshTunnels=767 vitest=0 node=0 gateSlot=0 OldestMin=121 load1=0.52 load5=0.58 load15=0.59');
    expect(excerpt).not.toMatch(/secret-host|12345|54321|-N|-L|\//);
  });

  it('classifies vitest, node and gate-slot processes and ignores every unrelated or near-miss process', () => {
    const psText = [
      '100 vitest run src/foo.test.ts',
      '200 node /opt/app/node_modules/.bin/vitest run',
      '300 node dist/server.js',
      '400 /usr/bin/bash /srv/bin/gate-slot --cap 3 -- make',
      '500 gate-slot run',
      '600 sshd: ops@pts/0',
      '700 ssh -L 1:2:3 host',
      '800 ssh -N -D 1080 host',
      '900 grep vitest',
      '1000 bash -c vitest',
      '1100 env node dist',
      'not a process line',
      '',
    ].join('\n');
    const census = parsed(psText);
    expect(census.vitest).toBe(2);
    expect(census.node).toBe(1);
    expect(census.gateSlot).toBe(2);
    expect(census.sshTunnels).toBe(0);
    expect(census.oldestMinutes).toBe(8);
  });

  it('reports oldestMinutes as null when no allowlisted process is counted', () => {
    expect(parsed('').oldestMinutes).toBeNull();
    expect(parsed('600 sshd: ops@pts/0\n900 grep vitest\n').oldestMinutes).toBeNull();
    expect(parsed('600 sshd: ops@pts/0\n').sshTunnels).toBe(0);
    expect(formatGateHostCensusExcerpt(parsed('600 sshd: ops@pts/0\n'))).toContain('OldestMin=unknown');
  });

  it('returns unknown load averages when loadavg text is empty or malformed', () => {
    const malformed = ['', '   ', '0.1 0.2', '0.1 x 0.3', '-1 0 0', '1e3 0 0', 'Infinity 0 0', 'NaN 1 1'];
    for (const loadAvgText of malformed) {
      const census = parsed('', loadAvgText);
      expect(census.load1, `load1 for ${JSON.stringify(loadAvgText)}`).toBe('unknown');
      expect(census.load5, `load5 for ${JSON.stringify(loadAvgText)}`).toBe('unknown');
      expect(census.load15, `load15 for ${JSON.stringify(loadAvgText)}`).toBe('unknown');
    }
    expect(parsed('', '0.52 0.58 0.59 1/1234 5678').load15).toBe(0.59);
  });

  it('parses every finite non-negative decimal load average, including more than six digits', () => {
    const census = parsed('', '0.1234567 1000000 12.5 1/1234 5678');
    expect(census.load1).toBe(0.1234567);
    expect(census.load5).toBe(1000000);
    expect(census.load15).toBe(12.5);
  });

  it('keeps the excerpt within 200 characters at the largest counts and load values the bounds allow', () => {
    const census = parsed(`${Array.from({ length: 37_000 }, () => '1 ssh -N -L x').join('\n')}\n`, '999999.999999 999999.999999 999999.999999 1/2 3\n');
    expect(census.sshTunnels).toBe(37_000);
    const excerpt = formatGateHostCensusExcerpt(census);
    expect(excerpt.length).toBeLessThanOrEqual(200);
    expect(excerpt).toMatch(/^[A-Za-z0-9=:._\- /]{0,200}$/);
  });

  it('refuses a psText field longer than the string bound with invalid-input', () => {
    expect(parseGateHostCensus({ psText: 'a'.repeat(524_289), loadAvgText: LOAD }, types.isProxy)).toEqual({
      ok: false,
      reason: 'invalid-input',
    });
    expect(parseGateHostCensus({ psText: 'a'.repeat(524_288), loadAvgText: LOAD }, types.isProxy).ok).toBe(true);
  });

  it('refuses null, undefined, non-records, wrong primitives, sparse arrays, and array-like inputs with invalid-input', () => {
    const cases: unknown[] = [
      null,
      undefined,
      'census',
      42,
      [],
      ['ssh -N -L'],
      sparseSsh(),
      { psText: '' },
      { loadAvgText: LOAD },
      { psText: '', loadAvgText: LOAD, extra: 1 },
      { psText: 5, loadAvgText: LOAD },
      { psText: '', loadAvgText: 5 },
      { psText: ['ssh -N -L'], loadAvgText: LOAD },
      { psText: '', loadAvgText: [0.5] },
      { psText: sparseSsh(), loadAvgText: LOAD },
      sparseSsh(),
      { length: 4_294_967_295 },
      { length: 3, 0: 'a' },
      Object.defineProperty([], 'length', { value: 1_000_000_000 }),
    ];
    for (const input of cases) {
      expect(parseGateHostCensus(input, types.isProxy)).toEqual({ ok: false, reason: 'invalid-input' });
    }
  });

  it('refuses throwing getters, Proxies, and prototype-polluting keys with hostile-input', () => {
    const throwingGetter = {
      get psText(): string {
        throw new Error('getter ran');
      },
      loadAvgText: LOAD,
    };
    const proxied = new Proxy({ psText: '', loadAvgText: LOAD }, {});
    const cases: unknown[] = [
      throwingGetter,
      proxied,
      JSON.parse('{"psText":"","loadAvgText":"","__proto__":{"polluted":true}}'),
      { psText: '', loadAvgText: LOAD, constructor: 'x' },
      { psText: '', loadAvgText: LOAD, prototype: 'x' },
    ];
    for (const input of cases) {
      expect(parseGateHostCensus(input, types.isProxy)).toEqual({ ok: false, reason: 'hostile-input' });
    }
  });

  it('passes the excerpt through the doctor evidence bundle un-withheld and within 200 characters', () => {
    const census = parsed(`${sshLines(767).join('\n')}\n`);
    const excerpt = formatGateHostCensusExcerpt(census);
    const bundle = buildDoctorEvidenceBundle({ id: 'INV1', observedAt: NOW, evidence: [excerpt] }, types.isProxy);
    expect(bundle.ok).toBe(true);
    if (!bundle.ok) return;
    expect(bundle.bundle.excerpts).toEqual([excerpt]);
    expect(bundle.bundle.excerpts[0]).not.toMatch(/withheld|client-content/);
    expect(bundle.bundle.excerpts[0].length).toBeLessThanOrEqual(200);
  });
});
